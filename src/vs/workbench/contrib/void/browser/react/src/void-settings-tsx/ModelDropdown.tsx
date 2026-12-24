/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Apache License, Version 2.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CODEEN_MANAGED_ONLY_MODE, CodeenQuotaState, FeatureName, isFeatureNameDisabled, modelSelectionsEqual, ThinkingEffort } from '../../../../../../../workbench/contrib/void/common/voidSettingsTypes.js'
import { getCodeenDynamicModelMeta, getModelCapabilities } from '../../../../../../../workbench/contrib/void/common/modelCapabilities.js'
import { useSettingsState, useAccessor } from '../util/services.js'
import { VOID_OPEN_SETTINGS_ACTION_ID } from '../../../voidSettingsPane.js'
import { modelFilterOfFeatureName, ModelOption } from '../../../../../../../workbench/contrib/void/common/voidSettingsService.js'
import { WarningBox } from './WarningBox.js'
import ErrorBoundary from '../sidebar-tsx/ErrorBoundary.js'
import { ChevronDown, ChevronRight, Check, Info, RefreshCw, Gauge } from 'lucide-react'

const optionsEqual = (m1: ModelOption[], m2: ModelOption[]) => {
	if (m1.length !== m2.length) return false
	for (let i = 0; i < m1.length; i++) {
		if (!modelSelectionsEqual(m1[i].selection, m2[i].selection)) return false
	}
	return true
}

const EFFORT_LABELS: Record<ThinkingEffort, string> = {
	none: 'Off',
	low: 'Low',
	medium: 'Medium',
	high: 'High',
	xhigh: 'Extra High',
	max: 'Max',
}

const VALID_EFFORTS = new Set<string>(['none', 'low', 'medium', 'high', 'xhigh', 'max'])

const formatModelDisplayName = (modelName: string): string => {
	const meta = getCodeenDynamicModelMeta(modelName)
	if (meta?.display_name) return meta.display_name
	const trimmed = modelName.trim()
	const accountsMatch = trimmed.match(/^accounts\/[^/]+\/models\/(.+)$/i)
	if (accountsMatch?.[1]) return accountsMatch[1]
	if (trimmed.includes('/')) {
		const segments = trimmed.split('/').filter(Boolean)
		if (segments.length >= 3) return segments[segments.length - 1]
		if (segments.length === 2 && segments[0].toLowerCase() === 'models') return segments[1]
	}
	return trimmed
}

const formatResetCountdown = (iso: string | undefined): string => {
	if (!iso) return ''
	const ms = new Date(iso).getTime() - Date.now()
	if (Number.isNaN(ms) || ms <= 0) return 'bientôt'
	const totalMin = Math.ceil(ms / 60_000)
	const h = Math.floor(totalMin / 60)
	const m = totalMin % 60
	if (h >= 24) {
		const d = Math.floor(h / 24)
		return `${d}j ${h % 24}h`
	}
	return h > 0 ? `${h}h ${m}m` : `${m}m`
}

const QuotaBar = ({ label, pct, resetAt, isLimiting }: { label: string; pct: number; resetAt: string; isLimiting: boolean }) => {
	const clamped = Math.max(0, Math.min(100, pct))
	const barFillColor = clamped <= 15 ? '#ef4444' : clamped <= 35 ? '#f59e0b' : 'var(--vscode-foreground, #e5e7eb)'
	return (
		<div className="space-y-1">
			<div className="flex items-center justify-between text-[10px] text-void-fg-3">
				<span className={isLimiting ? 'text-void-fg-1 font-medium' : ''}>{label}</span>
				<span>{clamped}% · {formatResetCountdown(resetAt)}</span>
			</div>
			<div className="h-1.5 w-full rounded-full bg-void-bg-3 overflow-hidden">
				<div
					className="h-full rounded-full transition-all duration-300"
					style={{ width: `${clamped}%`, backgroundColor: barFillColor }}
				/>
			</div>
		</div>
	)
}

const CodeenQuotaSection = ({ quota }: { quota: CodeenQuotaState | null | undefined }) => {
	const [open, setOpen] = useState(false)
	if (!quota) {
		return (
			<div className="flex items-center justify-between px-2.5 py-1.5 text-[11px] text-void-fg-3 border-t border-void-border-2/60">
				<span className="flex items-center gap-1.5">
					<Gauge size={12} className="opacity-70" />
					Codeen Cloud
				</span>
				<span className="text-[10px] opacity-70">Actif</span>
			</div>
		)
	}
	return (
		<div className="border-t border-void-border-2/60">
			<button
				type="button"
				onClick={(e) => { e.stopPropagation(); setOpen(v => !v) }}
				className="w-full flex items-center justify-between px-2.5 py-1.5 text-[11px] text-void-fg-2 hover:bg-void-bg-3/60 transition-colors cursor-pointer"
			>
				<span className="flex items-center gap-1.5">
					<Gauge size={12} />
					View Usage
				</span>
				<span className="flex items-center gap-1 text-[10px] text-void-fg-3">
					{quota.effective_remaining_pct}%
					<ChevronRight size={11} className={`transition-transform ${open ? 'rotate-90' : ''}`} />
				</span>
			</button>
			{open && (
				<div className="px-2.5 pb-2 pt-1 space-y-2 bg-void-bg-1/40">
					<div className="text-[10px] text-void-fg-3 font-medium">{quota.plan_name}</div>
					<QuotaBar
						label={quota.short_window.label || '5h'}
						pct={quota.short_window.remaining_pct}
						resetAt={quota.short_window.reset_at}
						isLimiting={quota.limiting_window === 'short'}
					/>
					<QuotaBar
						label={quota.long_window.label || '7j'}
						pct={quota.long_window.remaining_pct}
						resetAt={quota.long_window.reset_at}
						isLimiting={quota.limiting_window === 'long'}
					/>
				</div>
			)}
		</div>
	)
}

const ModelSelectBox = ({ options, featureName, className }: { options: ModelOption[], featureName: FeatureName, className: string }) => {
	const accessor = useAccessor()
	const voidSettingsService = accessor.get('IVoidSettingsService')
	const settingsState = useSettingsState()

	const [isOpen, setIsOpen] = useState(false)
	const [isRefreshing, setIsRefreshing] = useState(false)
	const [expandedEffortModel, setExpandedEffortModel] = useState<string | null>(null)
	const containerRef = useRef<HTMLDivElement>(null)

	const selection = settingsState.modelSelectionOfFeature[featureName]
	const selectedOption = (selection ? settingsState._modelOptions.find(v => modelSelectionsEqual(v.selection, selection)) : undefined) ?? options[0]

	const getEffortInfo = useCallback((opt: ModelOption) => {
		const caps = getModelCapabilities(opt.selection.providerName, opt.selection.modelName, settingsState.overridesOfModel)
		const slider = caps.reasoningCapabilities ? caps.reasoningCapabilities.reasoningSlider : undefined
		if (!slider || slider.type !== 'effort_slider') return null
		const values = slider.values.filter((v): v is ThinkingEffort => VALID_EFFORTS.has(v))
		if (values.length === 0) return null
		const saved = settingsState.optionsOfModelSelection[featureName]?.[opt.selection.providerName]?.[opt.selection.modelName]?.reasoningEffort
		const defaultVal = VALID_EFFORTS.has(slider.default) ? slider.default : values[0]
		const current = (saved && values.includes(saved as ThinkingEffort) ? saved : defaultVal) as ThinkingEffort
		return { values, current }
	}, [featureName, settingsState.optionsOfModelSelection, settingsState.overridesOfModel])

	const onChangeOption = useCallback((newOption: ModelOption) => {
		voidSettingsService.setModelSelectionOfFeature(featureName, newOption.selection)
		setIsOpen(false)
		setExpandedEffortModel(null)
	}, [voidSettingsService, featureName])

	const onSelectEffort = useCallback((opt: ModelOption, effort: ThinkingEffort) => {
		voidSettingsService.setModelSelectionOfFeature(featureName, opt.selection)
		voidSettingsService.setOptionsOfModelSelection(featureName, opt.selection.providerName, opt.selection.modelName, {
			reasoningEnabled: effort !== 'none',
			reasoningEffort: effort,
		})
		setIsOpen(false)
		setExpandedEffortModel(null)
	}, [voidSettingsService, featureName])

	const handleRefresh = useCallback(async (e: React.MouseEvent) => {
		e.stopPropagation()
		if (isRefreshing) return
		setIsRefreshing(true)
		try {
			await voidSettingsService.refreshCodeenGateway()
		} finally {
			setIsRefreshing(false)
		}
	}, [isRefreshing, voidSettingsService])

	useEffect(() => {
		if (!isOpen) return
		const onDocClick = (ev: MouseEvent) => {
			if (containerRef.current && !containerRef.current.contains(ev.target as Node)) {
				setIsOpen(false)
				setExpandedEffortModel(null)
			}
		}
		document.addEventListener('mousedown', onDocClick)
		return () => document.removeEventListener('mousedown', onDocClick)
	}, [isOpen])

	if (!selectedOption) return null

	const activeEffort = getEffortInfo(selectedOption)
	const activeLabel = formatModelDisplayName(selectedOption.selection.modelName)

	return (
		<div ref={containerRef} className="relative inline-block">
			<button
				type="button"
				onClick={() => setIsOpen(v => !v)}
				className={`flex items-center gap-1.5 cursor-pointer select-none ${className}`}
				title={activeEffort ? `${activeLabel} · Thinking effort: ${EFFORT_LABELS[activeEffort.current]}` : activeLabel}
			>
				<span className="truncate max-w-[160px]">{activeLabel}</span>
				{activeEffort && (
					<span className="text-[10px] text-void-fg-3 font-normal">{EFFORT_LABELS[activeEffort.current]}</span>
				)}
				<ChevronDown size={11} className={`opacity-70 transition-transform ${isOpen ? 'rotate-180' : ''}`} />
			</button>

			{isOpen && (
				<div className="absolute bottom-full left-0 mb-1.5 z-50 min-w-[250px] max-w-[300px] rounded-md border border-void-border-2 bg-void-bg-2 shadow-xl overflow-hidden">
					<div className="flex items-center justify-between px-2.5 py-1.5 border-b border-void-border-2/60">
						<span className="text-[11px] font-medium text-void-fg-3">Model</span>
						<button
							type="button"
							onClick={handleRefresh}
							title="Rafraîchir le catalogue serveur"
							className="p-0.5 rounded text-void-fg-3 hover:text-void-fg-1 hover:bg-void-bg-3/70 transition-colors cursor-pointer"
						>
							<RefreshCw size={12} className={isRefreshing ? 'animate-spin' : ''} />
						</button>
					</div>

					<div className="py-1 max-h-[290px] overflow-y-auto">
						{options.map(opt => {
							const isSelected = modelSelectionsEqual(opt.selection, selectedOption.selection)
							const meta = getCodeenDynamicModelMeta(opt.selection.modelName)
							const displayName = formatModelDisplayName(opt.selection.modelName)
							const effortInfo = getEffortInfo(opt)
							const key = `${opt.selection.providerName}:${opt.selection.modelName}`
							const isEffortExpanded = (expandedEffortModel === key || (expandedEffortModel === null && isSelected)) && !!effortInfo

							return (
								<div key={key} className="border-b border-void-border-2/30 last:border-b-0">
									<div className={`w-full flex items-center justify-between gap-1 px-2.5 py-1.5 text-[12px] transition-colors ${isSelected ? 'bg-void-bg-3/80 text-void-fg-1' : 'text-void-fg-2 hover:bg-void-bg-3/50 hover:text-void-fg-1'}`}>
										<button
											type="button"
											onClick={() => onChangeOption(opt)}
											className="flex items-center gap-1.5 min-w-0 flex-1 text-left cursor-pointer"
										>
											<span className="truncate font-medium">{displayName}</span>
											{effortInfo && (
												<span className="text-[10px] text-void-fg-3 shrink-0">{EFFORT_LABELS[effortInfo.current]}</span>
											)}
											{meta?.badge && (
												<span className="text-[9px] px-1 py-0.5 rounded bg-void-bg-3 text-void-fg-2 border border-void-border-2/60 shrink-0">
													{meta.badge}
												</span>
											)}
											{meta?.description && (
												<span title={meta.description} className="text-void-fg-3 hover:text-void-fg-1 shrink-0">
													<Info size={11} />
												</span>
											)}
										</button>
										<div className="flex items-center gap-1 shrink-0">
											{isSelected && !effortInfo && <Check size={12} />}
											{effortInfo && (
												<button
													type="button"
													onClick={(e) => {
														e.stopPropagation()
														setExpandedEffortModel(curr => (curr === key || (curr === null && isSelected)) ? '__none__' : key)
													}}
													title="Choisir le niveau de réflexion"
													className="p-0.5 rounded text-void-fg-3 hover:text-void-fg-1 hover:bg-void-bg-3 cursor-pointer"
												>
													<ChevronRight size={12} className={`transition-transform ${isEffortExpanded ? 'rotate-90' : ''}`} />
												</button>
											)}
										</div>
									</div>

									{isEffortExpanded && effortInfo && (
										<div className="px-2.5 pb-2 pt-1 bg-void-bg-1/50">
											<div className="text-[9px] uppercase tracking-wider text-void-fg-3 mb-1">Thinking effort</div>
											<div className="flex flex-wrap gap-1">
												{effortInfo.values.map(val => {
													const checked = isSelected && effortInfo.current === val
													return (
														<button
															key={val}
															type="button"
															onClick={(e) => { e.stopPropagation(); onSelectEffort(opt, val) }}
															className={`px-2 py-0.5 rounded text-[10px] border transition-colors cursor-pointer ${checked
																? 'bg-void-bg-3 text-void-fg-1 border-void-fg-2 font-medium'
																: 'bg-void-bg-2 text-void-fg-3 border-void-border-2/70 hover:text-void-fg-1 hover:border-void-border-1'
															}`}
														>
															{EFFORT_LABELS[val]}
														</button>
													)
												})}
											</div>
										</div>
									)}
								</div>
							)
						})}
					</div>

					<CodeenQuotaSection quota={settingsState.globalSettings.codeenQuota} />
				</div>
			)}
		</div>
	)
}


const MemoizedModelDropdown = ({ featureName, className }: { featureName: FeatureName, className: string }) => {
	const settingsState = useSettingsState()
	const oldOptionsRef = useRef<ModelOption[]>([])
	const [memoizedOptions, setMemoizedOptions] = useState(oldOptionsRef.current)

	const { filter, emptyMessage } = modelFilterOfFeatureName[featureName]

	const filtered = useMemo(() => {
		const base = settingsState._modelOptions.filter((o) => filter(o.selection, { chatMode: settingsState.globalSettings.chatMode, overridesOfModel: settingsState.overridesOfModel }))
		if (CODEEN_MANAGED_ONLY_MODE) {
			const codeenOnly = base.filter(o => o.selection.providerName === 'codeen')
			if (codeenOnly.length > 0) return codeenOnly
		}
		return base
	}, [settingsState._modelOptions, settingsState.globalSettings.chatMode, settingsState.overridesOfModel, filter])

	useEffect(() => {
		if (!optionsEqual(oldOptionsRef.current, filtered)) {
			setMemoizedOptions(filtered)
			oldOptionsRef.current = filtered
		}
	}, [filtered])

	if (memoizedOptions.length === 0) {
		return <WarningBox text={emptyMessage?.message || 'No models available'} />
	}

	return <ModelSelectBox featureName={featureName} options={memoizedOptions} className={className} />
}

export const ModelDropdown = ({ featureName, className }: { featureName: FeatureName, className: string }) => {
	const settingsState = useSettingsState()

	const accessor = useAccessor()
	const commandService = accessor.get('ICommandService')

	const openSettings = () => { commandService.executeCommand(VOID_OPEN_SETTINGS_ACTION_ID); };

	const { emptyMessage } = modelFilterOfFeatureName[featureName]

	const isDisabled = isFeatureNameDisabled(featureName, settingsState)
	if (isDisabled)
		return <WarningBox onClick={openSettings} text={
			emptyMessage && emptyMessage.priority === 'always' ? emptyMessage.message :
				isDisabled === 'needToEnableModel' ? 'Enable a model'
					: isDisabled === 'addModel' ? 'Add a model'
						: (isDisabled === 'addProvider' || isDisabled === 'notFilledIn' || isDisabled === 'providerNotAutoDetected') ? 'Provider required'
							: 'Provider required'
		} />

	return <ErrorBoundary>
		<MemoizedModelDropdown featureName={featureName} className={className} />
	</ErrorBoundary>
}
