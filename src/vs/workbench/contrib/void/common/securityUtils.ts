/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Apache License, Version 2.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

/**
 * Void Security Utils — Terminal Command Classification
 *
 * Classifies shell commands as safe (read-only) or unsafe (mutating/destructive).
 * Used to drive auto-approve logic and prompt warnings.
 */

// Commands that are always safe (read-only, no side effects)
const SAFE_COMMAND_PREFIXES = [
	'cat ', 'cat\t', 'echo ', 'echo\t',
	'ls ', 'ls\t', 'ls\n', 'ls',
	'pwd', 'whoami', 'hostname', 'date', 'uname',
	'which ', 'where ', 'type ',
	'head ', 'tail ', 'wc ', 'grep ', 'find ',
	'git status', 'git log', 'git diff', 'git show', 'git branch', 'git remote',
	'git stash list', 'git tag',
	'npm list', 'npm ls', 'npm outdated', 'npm audit',
	'node --version', 'node -v', 'npm --version', 'npm -v',
	'python --version', 'python3 --version',
	'env', 'printenv', 'set',
	'ps ', 'ps\t', 'ps\n', 'ps',
	'df ', 'du ', 'free ',
	'curl --help', 'wget --help',
	'test ', 'true', 'false',
	// Windows / PowerShell read-only diagnostics
	'dir ', 'dir\t', 'dir\n', 'dir',
	'get-volume', 'get-psdrive', 'get-ciminstance', 'get-childitem',
	'get-content', 'get-location', 'get-process', 'get-service',
	'get-item', 'get-itemproperty', 'get-date',
]

// Command patterns that are always destructive/risky (blocked unconditionally)
// Normal dev commands (mkdir, cp, mv, npm install, pip install, git commit/push, >, etc.)
// are classified as 'moderate' and go through user approval instead.
const UNSAFE_COMMAND_PATTERNS: RegExp[] = [
	/\brm\s+(-[rRfFi]+\s+)*(\/|~|\*|\.\.|[a-zA-Z]:\\)(\s|$)/, // rm targeting root, home, wildcard, or drive root
	/\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+\//,           // rm -rf /...
	/\brm\s+-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*\s+\//,           // rm -fr /...
	/\bsudo\b/,                             // privilege escalation
	/\bsu\b/,                               // switch user
	/\bshutdown\b/, /\breboot\b/,           // system control
	/\bformat\s+[a-zA-Z]:/i, /\bdiskpart\b/i, // disk operations
	/\bdd\s+if=/i, /\bmkfs\b/i,             // raw disk write / filesystem format
	/\bdrop\s+(?:database|schema)\b/i,      // DB destructive ops
	/\btruncate\s+table\b/i,
	/\bexport\s+\w+=.*&.*\|/,              // complex shell chains with export
	/\beval\b/,                             // eval (arbitrary code)
	/\bcurl\s+.*\s*\|\s*(?:bash|sh|zsh)/,  // curl | bash pattern
	/\bwget\s+.*\s*\|\s*(?:bash|sh|zsh)/,  // wget | bash pattern
	/\bchmod\s+(-R\s+)?777\s+\//,          // chmod 777 /
]

export type CommandRiskLevel = 'safe' | 'moderate' | 'destructive'

export type CommandClassification = {
	level: CommandRiskLevel;
	reason: string;
}

/**
 * Classifies a shell command by risk level.
 * - `safe`: read-only, no side effects — can be auto-approved
 * - `moderate`: writes files or installs packages — requires user review
 * - `destructive`: rm, kill, sudo, curl|bash etc. — always requires approval
 */
export function classifyCommand(command: string): CommandClassification {
	if (!command || !command.trim()) {
		return { level: 'safe', reason: 'Empty command' }
	}

	const trimmed = command.trim().toLowerCase()

	// Check destructive patterns first (highest priority)
	for (const pattern of UNSAFE_COMMAND_PATTERNS) {
		if (pattern.test(command)) {
			return {
				level: 'destructive',
				reason: `Matches destructive pattern: ${pattern.source}`
			}
		}
	}

	// Check safe prefixes
	for (const prefix of SAFE_COMMAND_PREFIXES) {
		if (trimmed.startsWith(prefix.toLowerCase().trim()) || trimmed === prefix.toLowerCase().trim()) {
			return { level: 'safe', reason: `Read-only command: ${prefix.trim()}` }
		}
	}

	// Default: moderate (needs user review but not critical)
	return {
		level: 'moderate',
		reason: 'Unknown command — requires user review'
	}
}

/**
 * Returns true if a command is a safe, read-only diagnostic command
 * (no redirections, subshell writes, or destructive patterns).
 */
export function isSafeReadOnlyCommand(command: string): boolean {
	if (!command || !command.trim()) return false
	// Reject redirections or command chaining that could hide a mutating command
	if (/[>;`]|&&|\|\|/.test(command)) return false
	return classifyCommand(command).level === 'safe'
}

/**
 * Returns true if a command should be auto-approved (safe, read-only)
 */
export function isCommandSafeToAutoApprove(command: string): boolean {
	return isSafeReadOnlyCommand(command)
}

/**
 * Returns a warning message for destructive commands (or null if safe)
 */
export function getCommandWarning(command: string): string | null {
	const classification = classifyCommand(command)
	if (classification.level === 'destructive') {
		return `⚠️ Destructive command detected: ${classification.reason}`
	}
	if (classification.level === 'moderate') {
		return `⚡ This command may have side effects.`
	}
	return null
}
