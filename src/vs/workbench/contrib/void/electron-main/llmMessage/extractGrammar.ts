/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Apache License, Version 2.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import { generateUuid } from '../../../../../base/common/uuid.js'
import { endsWithAnyPrefixOf, SurroundingsRemover } from '../../common/helpers/extractCodeFromResult.js'
import { availableTools, InternalToolInfo } from '../../common/prompt/prompts.js'
import { OnFinalMessage, OnText, RawToolCallObj, RawToolParamsObj } from '../../common/sendLLMMessageTypes.js'
import { ToolName, ToolParamName } from '../../common/toolsServiceTypes.js'
import { ChatMode } from '../../common/voidSettingsTypes.js'


// =============== reasoning ===============

const EFFORT_THINK_CHAR_LIMITS: Record<string, number> = {
	low: 10_000,
	medium: 28_000,
	high: 55_000,
	xhigh: 100_000,
}

export const detectThinkLoop = (reasoning: string, maxCharsOrEffort?: number | string): string | null => {
	if (!reasoning) return null
	const maxChars = typeof maxCharsOrEffort === 'number'
		? maxCharsOrEffort
		: (EFFORT_THINK_CHAR_LIMITS[(maxCharsOrEffort ?? 'medium').toLowerCase()] ?? 28_000)

	if (reasoning.length > maxChars) {
		return `Reasoning exceeded ${maxChars} characters and was stopped to prevent an infinite loop.`
	}

	// Detect indecision/oscillation loops (e.g. repeated Wait / Actually / Let's try without calling a tool)
	if (reasoning.length > 4_000) {
		const indecisionMatches = reasoning.match(/\b(?:wait,|actually,|let's try|hmm,|on second thought)\b/gi)
		if (indecisionMatches && indecisionMatches.length >= 10) {
			return `Indecision loop detected (${indecisionMatches.length} self-corrections without acting) and stopped.`
		}
	}

	const chunks = reasoning.split(/(?:\r?\n)+|(?<=[.!?])\s+/)
	const counts = new Map<string, number>()
	for (const raw of chunks) {
		const s = raw.trim()
		if (s.length <= 80) continue
		const next = (counts.get(s) ?? 0) + 1
		if (next >= 4) {
			return 'Repetitive reasoning loop detected and stopped.'
		}
		counts.set(s, next)
	}
	return null
}

// could simplify this - this assumes we can never add a tag without committing it to the user's screen, but that's not true
export const extractReasoningWrapper = (
	onText: OnText, onFinalMessage: OnFinalMessage, thinkTags: [string, string]
): { newOnText: OnText, newOnFinalMessage: OnFinalMessage } => {
	const [openTag, closeTag] = thinkTags
	if (!openTag || !closeTag) throw new Error(`thinkTags must not be empty if provided. Got ${JSON.stringify(thinkTags)}.`)

	const splitReasoning = (rawFullText: string, externalReasoning: string, isFinal: boolean): { fullText: string, fullReasoning: string } => {
		let fullText = ''
		let extractedReasoning = ''
		let cursor = 0
		let inThink = false

		while (cursor < rawFullText.length) {
			if (!inThink) {
				const openIdx = rawFullText.indexOf(openTag, cursor)
				if (openIdx === -1) {
					const rest = rawFullText.slice(cursor)
					if (!isFinal) {
						const partialOpen = endsWithAnyPrefixOf(rest, openTag)
						if (partialOpen && partialOpen !== openTag) {
							fullText += rest.slice(0, rest.length - partialOpen.length)
							break
						}
					}
					fullText += rest
					break
				}
				fullText += rawFullText.slice(cursor, openIdx)
				cursor = openIdx + openTag.length
				inThink = true
			}
			else {
				const closeIdx = rawFullText.indexOf(closeTag, cursor)
				if (closeIdx === -1) {
					const rest = rawFullText.slice(cursor)
					if (!isFinal) {
						const partialClose = endsWithAnyPrefixOf(rest, closeTag)
						if (partialClose && partialClose !== closeTag) {
							extractedReasoning += rest.slice(0, rest.length - partialClose.length)
							break
						}
					}
					extractedReasoning += rest
					break
				}
				extractedReasoning += rawFullText.slice(cursor, closeIdx)
				cursor = closeIdx + closeTag.length
				inThink = false
			}
		}

		let fullReasoning: string
		if (externalReasoning && extractedReasoning) {
			fullReasoning = externalReasoning.trim() === extractedReasoning.trim()
				? externalReasoning
				: `${externalReasoning}\n${extractedReasoning}`
		}
		else {
			fullReasoning = externalReasoning || extractedReasoning
		}

		return { fullText, fullReasoning }
	}

	const newOnText: OnText = ({ fullText: rawFullText, fullReasoning: externalReasoning, ...p }) => {
		const { fullText, fullReasoning } = splitReasoning(rawFullText, externalReasoning, false)
		onText({ ...p, fullText, fullReasoning })
	}

	const newOnFinalMessage: OnFinalMessage = ({ fullText: rawFullText, fullReasoning: externalReasoning, ...params }) => {
		const { fullText, fullReasoning } = splitReasoning(rawFullText, externalReasoning, true)
		onFinalMessage({ ...params, fullText, fullReasoning })
	}

	return { newOnText, newOnFinalMessage }
}


// =============== tools (XML) ===============



const findPartiallyWrittenToolTagAtEnd = (fullText: string, toolTags: string[]) => {
	for (const toolTag of toolTags) {
		const foundPrefix = endsWithAnyPrefixOf(fullText, toolTag)
		if (foundPrefix) {
			return [foundPrefix, toolTag] as const
		}
	}
	return false
}

const findIndexOfAny = (fullText: string, matches: string[]) => {
	for (const str of matches) {
		const idx = fullText.indexOf(str);
		if (idx !== -1) {
			return [idx, str] as const
		}
	}
	return null
}


type ToolOfToolName = { [toolName: string]: InternalToolInfo | undefined }
const parseXMLPrefixToToolCall = <T extends ToolName,>(toolName: T, toolId: string, str: string, toolOfToolName: ToolOfToolName): RawToolCallObj => {
	const paramsObj: RawToolParamsObj = {}
	const doneParams: ToolParamName<T>[] = []
	let isDone = false

	const getAnswer = (): RawToolCallObj => {
		// trim off all whitespace at and before first \n and after last \n for each param
		for (const p in paramsObj) {
			const paramName = p as ToolParamName<T>
			const orig = paramsObj[paramName]
			if (orig === undefined) continue
			paramsObj[paramName] = trimBeforeAndAfterNewLines(orig)
		}

		// return tool call
		const ans: RawToolCallObj = {
			name: toolName,
			rawParams: paramsObj,
			doneParams: doneParams,
			isDone: isDone,
			id: toolId,
		}
		return ans
	}

	// find first toolName tag
	const openToolTag = `<${toolName}>`
	let i = str.indexOf(openToolTag)
	if (i === -1) return getAnswer()
	let j = str.lastIndexOf(`</${toolName}>`)
	if (j === -1) j = Infinity
	else isDone = true


	str = str.substring(i + openToolTag.length, j)

	const pm = new SurroundingsRemover(str)

	const allowedParams = Object.keys(toolOfToolName[toolName]?.params ?? {}) as ToolParamName<T>[]
	if (allowedParams.length === 0) return getAnswer()
	let latestMatchedOpenParam: null | ToolParamName<T> = null
	let n = 0
	while (true) {
		n += 1
		if (n > 10) return getAnswer() // just for good measure as this code is early

		// find the param name opening tag
		let matchedOpenParam: null | ToolParamName<T> = null
		for (const paramName of allowedParams) {
			const removed = pm.removeFromStartUntilFullMatch(`<${paramName}>`, true)
			if (removed) {
				matchedOpenParam = paramName
				break
			}
		}
		// if did not find a new param, stop
		if (matchedOpenParam === null) {
			if (latestMatchedOpenParam !== null) {
				paramsObj[latestMatchedOpenParam] += pm.value()
			}
			return getAnswer()
		}
		else {
			latestMatchedOpenParam = matchedOpenParam
		}

		paramsObj[latestMatchedOpenParam] = ''

		// find the param name closing tag
		let matchedCloseParam: boolean = false
		let paramContents = ''
		for (const paramName of allowedParams) {
			const i = pm.i
			const closeTag = `</${paramName}>`
			const removed = pm.removeFromStartUntilFullMatch(closeTag, true)
			if (removed) {
				const i2 = pm.i
				paramContents = pm.originalS.substring(i, i2 - closeTag.length)
				matchedCloseParam = true
				break
			}
		}
		// if did not find a new close tag, stop
		if (!matchedCloseParam) {
			paramsObj[latestMatchedOpenParam] += pm.value()
			return getAnswer()
		}
		else {
			doneParams.push(latestMatchedOpenParam)
		}

		paramsObj[latestMatchedOpenParam] += paramContents
	}
}

export const extractXMLToolsWrapper = (
	onText: OnText,
	onFinalMessage: OnFinalMessage,
	chatMode: ChatMode | null,
	mcpTools: InternalToolInfo[] | undefined,
): { newOnText: OnText, newOnFinalMessage: OnFinalMessage } => {

	if (!chatMode) return { newOnText: onText, newOnFinalMessage: onFinalMessage }
	const tools = availableTools(chatMode, mcpTools)
	if (!tools) return { newOnText: onText, newOnFinalMessage: onFinalMessage }

	const toolOfToolName: ToolOfToolName = {}
	const toolOpenTags = tools.map(t => `<${t.name}>`)
	for (const t of tools) { toolOfToolName[t.name] = t }

	const toolId = generateUuid()

	// detect <availableTools[0]></availableTools[0]>, etc
	let fullText = '';
	let trueFullText = ''
	let latestToolCall: RawToolCallObj | undefined = undefined

	let foundOpenTag: { idx: number, toolName: ToolName } | null = null
	let openToolTagBuffer = '' // the characters we've seen so far that come after a < with no space afterwards, not yet added to fullText

	let prevFullTextLen = 0
	const newOnText: OnText = (params) => {
		const newText = params.fullText.substring(prevFullTextLen)
		prevFullTextLen = params.fullText.length
		trueFullText = params.fullText

		// console.log('NEWTEXT', JSON.stringify(newText))


		if (foundOpenTag === null) {
			const newFullText = openToolTagBuffer + newText
			// ensure the code below doesn't run if only half a tag has been written
			const isPartial = findPartiallyWrittenToolTagAtEnd(newFullText, toolOpenTags)
			if (isPartial) {
				// console.log('--- partial!!!')
				openToolTagBuffer += newText
			}
			// if no tooltag is partially written at the end, attempt to get the index
			else {
				// we will instantly retroactively remove this if it's a tag match
				fullText += openToolTagBuffer
				openToolTagBuffer = ''
				fullText += newText

				const i = findIndexOfAny(fullText, toolOpenTags)
				if (i !== null) {
					const [idx, toolTag] = i
					const toolName = toolTag.substring(1, toolTag.length - 1) as ToolName
					// console.log('found ', toolName)
					foundOpenTag = { idx, toolName }

					// do not count anything at or after i in fullText
					fullText = fullText.substring(0, idx)
				}


			}
		}

		// toolTagIdx is not null, so parse the XML
		if (foundOpenTag !== null) {
			latestToolCall = parseXMLPrefixToToolCall(
				foundOpenTag.toolName,
				toolId,
				trueFullText.substring(foundOpenTag.idx, Infinity),
				toolOfToolName,
			)
		}

		onText({
			...params,
			fullText,
			toolCall: latestToolCall,
		});
	};


	const newOnFinalMessage: OnFinalMessage = (params) => {
		// treat like just got text before calling onFinalMessage (or else we sometimes miss the final chunk that's new to finalMessage)
		newOnText({ ...params })

		fullText = fullText.trimEnd()
		const toolCall = latestToolCall

		// console.log('final message!!!', trueFullText)
		// console.log('----- returning ----\n', fullText)
		// console.log('----- tools ----\n', JSON.stringify(firstToolCallRef.current, null, 2))
		// console.log('----- toolCall ----\n', JSON.stringify(toolCall, null, 2))

		onFinalMessage({ ...params, fullText, toolCall: toolCall })
	}
	return { newOnText, newOnFinalMessage };
}



// trim all whitespace up until the first newline, and all whitespace up until the last newline
const trimBeforeAndAfterNewLines = (s: string) => {
	if (!s) return s;

	const firstNewLineIndex = s.indexOf('\n');

	if (firstNewLineIndex !== -1 && s.substring(0, firstNewLineIndex).trim() === '') {
		s = s.substring(firstNewLineIndex + 1, Infinity)
	}

	const lastNewLineIndex = s.lastIndexOf('\n');
	if (lastNewLineIndex !== -1 && s.substring(lastNewLineIndex + 1, Infinity).trim() === '') {
		s = s.substring(0, lastNewLineIndex)
	}

	return s
}
