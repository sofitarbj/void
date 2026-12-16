/*--------------------------------------------------------------------------------------
 *  Copyright 2026 Codeen AI. All rights reserved.
 *  Licensed under the Apache License, Version 2.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import { IServerChannel } from '../../../../base/parts/ipc/common/ipc.js';
import { Event } from '../../../../base/common/event.js';
import { spawn, execFile, ChildProcess } from 'child_process';
import * as fs from 'fs';

export interface CommandExecutorRunParams {
	runId: string;
	command: string;
	cwd?: string;
	timeoutMs?: number;
}

export interface CommandExecutorAbortParams {
	runId: string;
}

export interface CommandExecutorRunResult {
	output: string;
	exitCode: number | null;
	timedOut: boolean;
	interrupted: boolean;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 180_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_OUTPUT_CHARS = 60_000;

export class CommandExecutorChannel implements IServerChannel {
	private readonly _running = new Map<string, { child: ChildProcess; markInterrupted: () => void }>();

	listen(_: unknown, event: string): Event<any> {
		throw new Error(`CommandExecutorChannel: Event not found: ${event}`);
	}

	async call(_: unknown, command: string, params?: any): Promise<any> {
		if (command === 'run') {
			return this._run(params as CommandExecutorRunParams);
		}
		if (command === 'abort') {
			this._abort(params as CommandExecutorAbortParams);
			return;
		}
		throw new Error(`CommandExecutorChannel: command "${command}" not recognized.`);
	}

	private _killProcessTree(child: ChildProcess): void {
		const pid = child.pid;
		if (!pid) {
			try { child.kill(); } catch { }
			return;
		}
		if (process.platform === 'win32') {
			execFile('taskkill', ['/pid', String(pid), '/T', '/F'], () => {
				try { child.kill(); } catch { }
			});
		} else {
			try { process.kill(-pid, 'SIGTERM'); } catch {
				try { child.kill('SIGTERM'); } catch { }
			}
			setTimeout(() => {
				try { process.kill(-pid, 'SIGKILL'); } catch {
					try { child.kill('SIGKILL'); } catch { }
				}
			}, 1_500);
		}
	}

	private _run(params: CommandExecutorRunParams): Promise<CommandExecutorRunResult> {
		const { runId, command, cwd } = params;
		const timeoutMs = Math.min(Math.max(MIN_TIMEOUT_MS, params.timeoutMs ?? DEFAULT_TIMEOUT_MS), MAX_TIMEOUT_MS);

		return new Promise<CommandExecutorRunResult>((resolve) => {
			let output = '';
			let truncated = false;
			let timedOut = false;
			let interrupted = false;
			let settled = false;

			const appendOutput = (chunk: Buffer | string) => {
				if (truncated) return;
				const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
				if (output.length + text.length > MAX_OUTPUT_CHARS) {
					output += text.slice(0, Math.max(0, MAX_OUTPUT_CHARS - output.length));
					output += `\n...[output truncated at ${MAX_OUTPUT_CHARS} chars]`;
					truncated = true;
				} else {
					output += text;
				}
			};

			const finish = (exitCode: number | null) => {
				if (settled) return;
				settled = true;
				if (timer) clearTimeout(timer);
				this._running.delete(runId);
				resolve({ output, exitCode, timedOut, interrupted });
			};

			let child: ChildProcess;
			try {
				if (process.platform === 'win32') {
					const script = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8;\n${command}`;
					const encoded = Buffer.from(script, 'utf16le').toString('base64');
					child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
						cwd: cwd || undefined,
						windowsHide: true,
						env: { ...process.env },
					});
				} else {
					const shell = fs.existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
					child = spawn(shell, ['-lc', command], {
						cwd: cwd || undefined,
						detached: true,
						env: { ...process.env },
					});
				}
			} catch (err) {
				appendOutput(err instanceof Error ? err.message : String(err));
				finish(-1);
				return;
			}

			const timer = setTimeout(() => {
				if (settled) return;
				timedOut = true;
				this._killProcessTree(child);
			}, timeoutMs);

			this._running.set(runId, {
				child,
				markInterrupted: () => { interrupted = true; },
			});

			child.stdout?.on('data', appendOutput);
			child.stderr?.on('data', appendOutput);

			child.on('error', (err) => {
				appendOutput(err instanceof Error ? err.message : String(err));
				finish(-1);
			});

			child.on('close', (code) => {
				finish(code);
			});
		});
	}

	private _abort(params: CommandExecutorAbortParams): void {
		const entry = this._running.get(params.runId);
		if (!entry) return;
		entry.markInterrupted();
		this._killProcessTree(entry.child);
		this._running.delete(params.runId);
	}

	dispose(): void {
		for (const [, entry] of this._running) {
			entry.markInterrupted();
			this._killProcessTree(entry.child);
		}
		this._running.clear();
	}
}
