/*--------------------------------------------------------------------------------------
 *  Copyright 2025 Glass Devtools, Inc. All rights reserved.
 *  Licensed under the Apache License, Version 2.0. See LICENSE.txt for more information.
 *--------------------------------------------------------------------------------------*/

import { Emitter, Event } from '../../../../base/common/event.js';
import { Disposable } from '../../../../base/common/lifecycle.js';
import { deepClone } from '../../../../base/common/objects.js';
import { generateUuid } from '../../../../base/common/uuid.js';
import { IEncryptionService } from '../../../../platform/encryption/common/encryptionService.js';
import { registerSingleton, InstantiationType } from '../../../../platform/instantiation/common/extensions.js';
import { createDecorator } from '../../../../platform/instantiation/common/instantiation.js';
import { IStorageService, StorageScope, StorageTarget } from '../../../../platform/storage/common/storage.js';
import { IMetricsService } from './metricsService.js';
import { defaultProviderSettings, getModelCapabilities, ModelOverrides, setCodeenDynamicModels } from './modelCapabilities.js';
import { VOID_SETTINGS_STORAGE_KEY } from './storageKeys.js';
import { CodeenDynamicModelMeta, CodeenQuotaState, defaultSettingsOfProvider, FeatureName, ProviderName, ModelSelectionOfFeature, SettingsOfProvider, SettingName, providerNames, ModelSelection, modelSelectionsEqual, featureNames, VoidStatefulModelInfo, GlobalSettings, GlobalSettingName, defaultGlobalSettings, ModelSelectionOptions, OptionsOfModelSelection, ChatMode, OverridesOfModel, defaultOverridesOfModel, MCPUserStateOfName as MCPUserStateOfName, MCPUserState } from './voidSettingsTypes.js';


// name is the name in the dropdown
export type ModelOption = { name: string, selection: ModelSelection }



type SetSettingOfProviderFn = <S extends SettingName>(
	providerName: ProviderName,
	settingName: S,
	newVal: SettingsOfProvider[ProviderName][S extends keyof SettingsOfProvider[ProviderName] ? S : never],
) => Promise<void>;

type SetModelSelectionOfFeatureFn = <K extends FeatureName>(
	featureName: K,
	newVal: ModelSelectionOfFeature[K],
) => Promise<void>;

type SetGlobalSettingFn = <T extends GlobalSettingName>(settingName: T, newVal: GlobalSettings[T]) => void;

type SetOptionsOfModelSelection = (featureName: FeatureName, providerName: ProviderName, modelName: string, newVal: Partial<ModelSelectionOptions>) => void


export type VoidSettingsState = {
	readonly settingsOfProvider: SettingsOfProvider; // optionsOfProvider
	readonly modelSelectionOfFeature: ModelSelectionOfFeature; // stateOfFeature
	readonly optionsOfModelSelection: OptionsOfModelSelection;
	readonly overridesOfModel: OverridesOfModel;
	readonly globalSettings: GlobalSettings;
	readonly mcpUserStateOfName: MCPUserStateOfName; // user-controlled state of MCP servers

	readonly _modelOptions: ModelOption[] // computed based on the two above items
}

// type RealVoidSettings = Exclude<keyof VoidSettingsState, '_modelOptions'>
// type EventProp<T extends RealVoidSettings = RealVoidSettings> = T extends 'globalSettings' ? [T, keyof VoidSettingsState[T]] : T | 'all'


export interface IVoidSettingsService {
	readonly _serviceBrand: undefined;
	readonly state: VoidSettingsState; // in order to play nicely with react, you should immutably change state
	readonly waitForInitState: Promise<void>;

	onDidChangeState: Event<void>;

	setSettingOfProvider: SetSettingOfProviderFn;
	setModelSelectionOfFeature: SetModelSelectionOfFeatureFn;
	setOptionsOfModelSelection: SetOptionsOfModelSelection;
	setGlobalSetting: SetGlobalSettingFn;
	// setMCPServerStates: (newStates: MCPServerStates) => Promise<void>;

	// setting to undefined CLEARS it, unlike others:
	setOverridesOfModel(providerName: ProviderName, modelName: string, overrides: Partial<ModelOverrides> | undefined): Promise<void>;

	dangerousSetState(newState: VoidSettingsState): Promise<void>;
	resetState(): Promise<void>;

	setAutodetectedModels(providerName: ProviderName, modelNames: string[], logging: object): void;
	toggleModelHidden(providerName: ProviderName, modelName: string): void;
	addModel(providerName: ProviderName, modelName: string): void;
	deleteModel(providerName: ProviderName, modelName: string): boolean;

	addMCPUserStateOfNames(userStateOfName: MCPUserStateOfName): Promise<void>;
	removeMCPUserStateOfNames(serverNames: string[]): Promise<void>;
	setMCPServerState(serverName: string, state: MCPUserState): Promise<void>;

	refreshCodeenGateway(): Promise<void>;
	updateCodeenQuotaFromHeaders(headers: { remainingPct?: number; shortPct?: number; longPct?: number; resetAt?: string; limiting?: string }): void;
}




const _modelsWithSwappedInNewModels = (options: { existingModels: VoidStatefulModelInfo[], models: string[], type: 'autodetected' | 'default' }) => {
	const { existingModels, models, type } = options

	const existingModelsMap: Record<string, VoidStatefulModelInfo> = {}
	for (const existingModel of existingModels) {
		existingModelsMap[existingModel.modelName] = existingModel
	}

	const newDefaultModels = models.map((modelName, i) => ({ modelName, type, isHidden: !!existingModelsMap[modelName]?.isHidden, }))

	return [
		...newDefaultModels, // swap out all the models of this type for the new models of this type
		...existingModels.filter(m => {
			const keep = m.type !== type
			return keep
		})
	]
}


export const modelFilterOfFeatureName: {
	[featureName in FeatureName]: {
		filter: (
			o: ModelSelection,
			opts: { chatMode: ChatMode, overridesOfModel: OverridesOfModel }
		) => boolean;
		emptyMessage: null | { message: string, priority: 'always' | 'fallback' }
	} } = {
	'Autocomplete': { filter: (o, opts) => getModelCapabilities(o.providerName, o.modelName, opts.overridesOfModel).supportsFIM, emptyMessage: { message: 'No models support FIM', priority: 'always' } },
	'Chat': { filter: o => true, emptyMessage: null, },
	'Ctrl+K': { filter: o => true, emptyMessage: null, },
	'Apply': { filter: o => true, emptyMessage: null, },
	'SCM': { filter: o => true, emptyMessage: null, },
}


const _stateWithMergedDefaultModels = (state: VoidSettingsState): VoidSettingsState => {
	let newSettingsOfProvider = state.settingsOfProvider

	// recompute default models
	for (const providerName of providerNames) {
		const defaultModels = defaultSettingsOfProvider[providerName]?.models ?? []
		const currentModels = newSettingsOfProvider[providerName]?.models ?? []
		const defaultModelNames = defaultModels.map(m => m.modelName)
		const newModels = _modelsWithSwappedInNewModels({ existingModels: currentModels, models: defaultModelNames, type: 'default' })
		newSettingsOfProvider = {
			...newSettingsOfProvider,
			[providerName]: {
				...newSettingsOfProvider[providerName],
				models: newModels,
			},
		}
	}
	return {
		...state,
		settingsOfProvider: newSettingsOfProvider,
	}
}

const _validatedModelState = (state: Omit<VoidSettingsState, '_modelOptions'>): VoidSettingsState => {

	let newSettingsOfProvider = state.settingsOfProvider

	// recompute _didFillInProviderSettings
	for (const providerName of providerNames) {
		const settingsAtProvider = newSettingsOfProvider[providerName]

		const didFillInProviderSettings = Object.keys(defaultProviderSettings[providerName]).every(key => {
			if (providerName === 'codeen' && key === 'apiKey') {
				const endpoint = String(settingsAtProvider.endpoint || '').trim()
				const isLocalEndpoint = /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(endpoint)
				if (isLocalEndpoint) return true // apiKey is optional only for local dev codeen-llm-router
			}
			return !!settingsAtProvider[key as keyof typeof settingsAtProvider]
		})

		if (didFillInProviderSettings === settingsAtProvider._didFillInProviderSettings) continue

		newSettingsOfProvider = {
			...newSettingsOfProvider,
			[providerName]: {
				...settingsAtProvider,
				_didFillInProviderSettings: didFillInProviderSettings,
			},
		}
	}

	// update model options
	let newModelOptions: ModelOption[] = []
	for (const providerName of providerNames) {
		const providerTitle = providerName // displayInfoOfProviderName(providerName).title.toLowerCase() // looks better lowercase, best practice to not use raw providerName
		if (!newSettingsOfProvider[providerName]._didFillInProviderSettings) continue // if disabled, don't display model options
		for (const { modelName, isHidden } of newSettingsOfProvider[providerName].models) {
			if (isHidden) continue
			newModelOptions.push({ name: `${modelName} (${providerTitle})`, selection: { providerName, modelName } })
		}
	}

	// now that model options are updated, make sure the selection is valid
	// if the user-selected model is no longer in the list, update the selection for each feature that needs it to something relevant (the 0th model available, or null)
	let newModelSelectionOfFeature = state.modelSelectionOfFeature
	for (const featureName of featureNames) {

		const { filter } = modelFilterOfFeatureName[featureName]
		const filterOpts = { chatMode: state.globalSettings.chatMode, overridesOfModel: state.overridesOfModel }
		const modelOptionsForThisFeature = newModelOptions.filter((o) => filter(o.selection, filterOpts))

		const modelSelectionAtFeature = newModelSelectionOfFeature[featureName]
		const selnIdx = modelSelectionAtFeature === null ? -1 : modelOptionsForThisFeature.findIndex(m => modelSelectionsEqual(m.selection, modelSelectionAtFeature))

		if (selnIdx !== -1) continue // no longer in list, so update to 1st in list or null

		newModelSelectionOfFeature = {
			...newModelSelectionOfFeature,
			[featureName]: modelOptionsForThisFeature.length === 0 ? null : modelOptionsForThisFeature[0].selection
		}
	}


	const newState = {
		...state,
		settingsOfProvider: newSettingsOfProvider,
		modelSelectionOfFeature: newModelSelectionOfFeature,
		overridesOfModel: state.overridesOfModel,
		_modelOptions: newModelOptions,
	} satisfies VoidSettingsState

	return newState
}





const defaultState = () => {
	const d: VoidSettingsState = {
		settingsOfProvider: deepClone(defaultSettingsOfProvider),
		modelSelectionOfFeature: { 'Chat': null, 'Ctrl+K': null, 'Autocomplete': null, 'Apply': null, 'SCM': null },
		globalSettings: deepClone(defaultGlobalSettings),
		optionsOfModelSelection: { 'Chat': {}, 'Ctrl+K': {}, 'Autocomplete': {}, 'Apply': {}, 'SCM': {} },
		overridesOfModel: deepClone(defaultOverridesOfModel),
		_modelOptions: [], // computed later
		mcpUserStateOfName: {},
	}
	return d
}


export const IVoidSettingsService = createDecorator<IVoidSettingsService>('VoidSettingsService');
class VoidSettingsService extends Disposable implements IVoidSettingsService {
	_serviceBrand: undefined;

	private readonly _onDidChangeState = new Emitter<void>();
	readonly onDidChangeState: Event<void> = this._onDidChangeState.event; // this is primarily for use in react, so react can listen + update on state changes

	state: VoidSettingsState;

	private readonly _resolver: () => void
	waitForInitState: Promise<void> // await this if you need a valid state initially

	constructor(
		@IStorageService private readonly _storageService: IStorageService,
		@IEncryptionService private readonly _encryptionService: IEncryptionService,
		@IMetricsService private readonly _metricsService: IMetricsService,
		// could have used this, but it's clearer the way it is (+ slightly different eg StorageTarget.USER)
		// @ISecretStorageService private readonly _secretStorageService: ISecretStorageService,
	) {
		super()

		// at the start, we haven't read the partial config yet, but we need to set state to something
		this.state = defaultState()
		let resolver: () => void = () => { }
		this.waitForInitState = new Promise((res, rej) => resolver = res)
		this._resolver = resolver

		this.readAndInitializeState()
	}




	dangerousSetState = async (newState: VoidSettingsState) => {
		const defaults = defaultState()
		const incoming = (newState && typeof newState === 'object' ? newState : {}) as Partial<VoidSettingsState>
		const mergedSettingsOfProvider = deepClone(defaults.settingsOfProvider)
		for (const providerName of providerNames) {
			const incomingProvider = incoming.settingsOfProvider?.[providerName]
			if (incomingProvider && typeof incomingProvider === 'object') {
				mergedSettingsOfProvider[providerName] = {
					...mergedSettingsOfProvider[providerName],
					...incomingProvider,
					models: Array.isArray(incomingProvider.models) ? incomingProvider.models : mergedSettingsOfProvider[providerName].models,
				} as any
			}
		}
		const normalizedState: VoidSettingsState = {
			...defaults,
			...incoming,
			settingsOfProvider: mergedSettingsOfProvider,
			modelSelectionOfFeature: {
				...defaults.modelSelectionOfFeature,
				...(incoming.modelSelectionOfFeature && typeof incoming.modelSelectionOfFeature === 'object' ? incoming.modelSelectionOfFeature : {}),
			},
			optionsOfModelSelection: {
				...defaults.optionsOfModelSelection,
				...(incoming.optionsOfModelSelection && typeof incoming.optionsOfModelSelection === 'object' ? incoming.optionsOfModelSelection : {}),
			},
			overridesOfModel: {
				...defaults.overridesOfModel,
				...(incoming.overridesOfModel && typeof incoming.overridesOfModel === 'object' ? incoming.overridesOfModel : {}),
			},
			globalSettings: {
				...defaults.globalSettings,
				...(incoming.globalSettings && typeof incoming.globalSettings === 'object' ? incoming.globalSettings : {}),
				chatMode: 'agent',
				executionMode: incoming.globalSettings?.executionMode === 'free' ? 'free' : 'restricted',
			},
			mcpUserStateOfName: incoming.mcpUserStateOfName && typeof incoming.mcpUserStateOfName === 'object' ? incoming.mcpUserStateOfName : {},
		}
		this.state = _validatedModelState(_stateWithMergedDefaultModels(normalizedState))
		await this._storeState()
		this._onDidChangeState.fire()
		this._onUpdate_syncApplyToChat()
		this._onUpdate_syncSCMToChat()
	}
	async resetState() {
		await this.dangerousSetState(defaultState())
	}




	async readAndInitializeState() {
		let readS: VoidSettingsState
		try {
			readS = await this._readState();
			// 1.0.3 addition, remove when enough users have had this code run
			if (readS.globalSettings.includeToolLintErrors === undefined) readS.globalSettings.includeToolLintErrors = true

			// autoapprove is now an obj not a boolean (1.2.5)
			if (typeof readS.globalSettings.autoApprove === 'boolean') readS.globalSettings.autoApprove = {}

			// 1.3.5 add source control feature
			if (readS.modelSelectionOfFeature && !readS.modelSelectionOfFeature['SCM']) {
				readS.modelSelectionOfFeature['SCM'] = deepClone(readS.modelSelectionOfFeature['Chat'])
				readS.optionsOfModelSelection['SCM'] = deepClone(readS.optionsOfModelSelection['Chat'])
			}
			// add disableSystemMessage feature
			if (readS.globalSettings.disableSystemMessage === undefined) readS.globalSettings.disableSystemMessage = false;
			
			// add autoAcceptLLMChanges feature
			if (readS.globalSettings.autoAcceptLLMChanges === undefined) readS.globalSettings.autoAcceptLLMChanges = false;

			// Enforce single automatic agent mode (normalize legacy 'normal' / 'gather' modes)
			if (readS.globalSettings.chatMode !== 'agent') readS.globalSettings.chatMode = 'agent';

			// Normalize executionMode to 'restricted' if missing or invalid
			if (readS.globalSettings.executionMode !== 'restricted' && readS.globalSettings.executionMode !== 'free') {
				readS.globalSettings.executionMode = 'restricted';
			}
		}
		catch (e) {
			readS = defaultState()
		}

		// the stored data structure might be outdated, so we need to update it here
		try {
			readS = {
				...defaultState(),
				...readS,
				// no idea why this was here, seems like a bug
				// ...defaultSettingsOfProvider,
				// ...readS.settingsOfProvider,
			}

			for (const providerName of providerNames) {
				readS.settingsOfProvider[providerName] = {
					...defaultSettingsOfProvider[providerName],
					...readS.settingsOfProvider[providerName],
				} as any

				// conversion from 1.0.3 to 1.2.5 (can remove this when enough people update)
				for (const m of readS.settingsOfProvider[providerName].models) {
					if (!m.type) {
						const old = (m as { isAutodetected?: boolean; isDefault?: boolean })
						if (old.isAutodetected)
							m.type = 'autodetected'
						else if (old.isDefault)
							m.type = 'default'
						else m.type = 'custom'
					}
				}

				// Migrate legacy local dev defaults for Codeen Gateway to the configured production gateway and API key
				if (providerName === 'codeen') {
					const codeenSettings = readS.settingsOfProvider[providerName]
					const normalizedEndpoint = (codeenSettings.endpoint || '').trim().replace(/\/+$/, '').toLowerCase()
					const legacyEndpoints = new Set([
						'http://127.0.0.1:8080/v1',
						'http://127.0.0.1:8080',
						'http://localhost:8080/v1',
						'http://localhost:8080',
					])
					if (legacyEndpoints.has(normalizedEndpoint) && !codeenSettings.apiKey) {
						codeenSettings.endpoint = defaultProviderSettings.codeen.endpoint
						codeenSettings.apiKey = defaultProviderSettings.codeen.apiKey
					}
				}

				// remove when enough people have had it run (default is now {})
				if (providerName === 'openAICompatible' && !readS.settingsOfProvider[providerName].headersJSON) {
					readS.settingsOfProvider[providerName].headersJSON = '{}'
				}
			}
		}

		catch (e) {
			readS = defaultState()
		}

		this.state = readS
		// Restore cached Codeen dynamic model metadata immediately for fast startup
		if (this.state.globalSettings.codeenDynamicModels) {
			setCodeenDynamicModels(this.state.globalSettings.codeenDynamicModels)
		}
		// Ensure stable per-machine device_id exists for V1 Managed Gateway auth
		if (!this.state.globalSettings.codeenDeviceId) {
			this.state = {
				...this.state,
				globalSettings: {
					...this.state.globalSettings,
					codeenDeviceId: generateUuid(),
				},
			}
		}
		this.state = _stateWithMergedDefaultModels(this.state)
		this.state = _validatedModelState(this.state);


		this._resolver();
		this._onDidChangeState.fire();

		// Fire-and-forget initial sync + periodic refresh every 15 minutes
		void this.refreshCodeenGateway()
		const refreshHandle = setInterval(() => {
			void this.refreshCodeenGateway()
		}, 15 * 60 * 1000)
		this._register({ dispose: () => clearInterval(refreshHandle) })

	}


	private async _readState(): Promise<VoidSettingsState> {
		const encryptedState = this._storageService.get(VOID_SETTINGS_STORAGE_KEY, StorageScope.APPLICATION)

		if (!encryptedState)
			return defaultState()

		const stateStr = await this._encryptionService.decrypt(encryptedState)
		const state = JSON.parse(stateStr)
		return state
	}


	private async _storeState() {
		const state = this.state
		const encryptedState = await this._encryptionService.encrypt(JSON.stringify(state))
		this._storageService.store(VOID_SETTINGS_STORAGE_KEY, encryptedState, StorageScope.APPLICATION, StorageTarget.USER);
	}

	setSettingOfProvider: SetSettingOfProviderFn = async (providerName, settingName, newVal) => {

		const newModelSelectionOfFeature = this.state.modelSelectionOfFeature

		const newOptionsOfModelSelection = this.state.optionsOfModelSelection

		const newSettingsOfProvider: SettingsOfProvider = {
			...this.state.settingsOfProvider,
			[providerName]: {
				...this.state.settingsOfProvider[providerName],
				[settingName]: newVal,
			}
		}

		const newGlobalSettings = this.state.globalSettings
		const newOverridesOfModel = this.state.overridesOfModel
		const newMCPUserStateOfName = this.state.mcpUserStateOfName

		const newState = {
			modelSelectionOfFeature: newModelSelectionOfFeature,
			optionsOfModelSelection: newOptionsOfModelSelection,
			settingsOfProvider: newSettingsOfProvider,
			globalSettings: newGlobalSettings,
			overridesOfModel: newOverridesOfModel,
			mcpUserStateOfName: newMCPUserStateOfName,
		}

		this.state = _validatedModelState(newState)

		await this._storeState()
		this._onDidChangeState.fire()

	}


	private _onUpdate_syncApplyToChat() {
		if (!this.state.globalSettings.syncApplyToChat) return
		// if sync is turned on, sync (call this whenever Chat model or !!sync changes)
		this.setModelSelectionOfFeature('Apply', deepClone(this.state.modelSelectionOfFeature['Chat']))
	}

	private _onUpdate_syncSCMToChat() {
		if (!this.state.globalSettings.syncSCMToChat) return
		this.setModelSelectionOfFeature('SCM', deepClone(this.state.modelSelectionOfFeature['Chat']))
	}

	setGlobalSetting: SetGlobalSettingFn = async (settingName, newVal) => {
		const newState: VoidSettingsState = {
			...this.state,
			globalSettings: {
				...this.state.globalSettings,
				[settingName]: newVal
			}
		}
		this.state = _validatedModelState(newState)
		await this._storeState()
		this._onDidChangeState.fire()

		// hooks
		if (this.state.globalSettings.syncApplyToChat) this._onUpdate_syncApplyToChat()
		if (this.state.globalSettings.syncSCMToChat) this._onUpdate_syncSCMToChat()

	}


	setModelSelectionOfFeature: SetModelSelectionOfFeatureFn = async (featureName, newVal) => {
		const newState: VoidSettingsState = {
			...this.state,
			modelSelectionOfFeature: {
				...this.state.modelSelectionOfFeature,
				[featureName]: newVal
			}
		}

		this.state = _validatedModelState(newState)

		await this._storeState()
		this._onDidChangeState.fire()

		// hooks
		if (featureName === 'Chat') {
			// When Chat model changes, update synced features
			this._onUpdate_syncApplyToChat()
			this._onUpdate_syncSCMToChat()
		}
	}


	setOptionsOfModelSelection = async (featureName: FeatureName, providerName: ProviderName, modelName: string, newVal: Partial<ModelSelectionOptions>) => {
		const newState: VoidSettingsState = {
			...this.state,
			optionsOfModelSelection: {
				...this.state.optionsOfModelSelection,
				[featureName]: {
					...this.state.optionsOfModelSelection[featureName],
					[providerName]: {
						...this.state.optionsOfModelSelection[featureName][providerName],
						[modelName]: {
							...this.state.optionsOfModelSelection[featureName][providerName]?.[modelName],
							...newVal
						}
					}
				}
			}
		}
		this.state = _validatedModelState(newState)

		await this._storeState()
		this._onDidChangeState.fire()
	}

	setOverridesOfModel = async (providerName: ProviderName, modelName: string, overrides: Partial<ModelOverrides> | undefined) => {
		const newState: VoidSettingsState = {
			...this.state,
			overridesOfModel: {
				...this.state.overridesOfModel,
				[providerName]: {
					...this.state.overridesOfModel[providerName],
					[modelName]: overrides === undefined ? undefined : {
						...this.state.overridesOfModel[providerName][modelName],
						...overrides
					},
				}
			}
		};

		this.state = _validatedModelState(newState);
		await this._storeState();
		this._onDidChangeState.fire();

		this._metricsService.capture('Update Model Overrides', { providerName, modelName, overrides });
	}




	setAutodetectedModels(providerName: ProviderName, autodetectedModelNames: string[], logging: object) {

		const { models } = this.state.settingsOfProvider[providerName]
		const oldModelNames = models.map(m => m.modelName)

		const newModels = _modelsWithSwappedInNewModels({ existingModels: models, models: autodetectedModelNames, type: 'autodetected' })
		this.setSettingOfProvider(providerName, 'models', newModels)

		// if the models changed, log it
		const new_names = newModels.map(m => m.modelName)
		if (!(oldModelNames.length === new_names.length
			&& oldModelNames.every((_, i) => oldModelNames[i] === new_names[i]))
		) {
			this._metricsService.capture('Autodetect Models', { providerName, newModels: newModels, ...logging })
		}
	}
	toggleModelHidden(providerName: ProviderName, modelName: string) {


		const { models } = this.state.settingsOfProvider[providerName]
		const modelIdx = models.findIndex(m => m.modelName === modelName)
		if (modelIdx === -1) return
		const newIsHidden = !models[modelIdx].isHidden
		const newModels: VoidStatefulModelInfo[] = [
			...models.slice(0, modelIdx),
			{ ...models[modelIdx], isHidden: newIsHidden },
			...models.slice(modelIdx + 1, Infinity)
		]
		this.setSettingOfProvider(providerName, 'models', newModels)

		this._metricsService.capture('Toggle Model Hidden', { providerName, modelName, newIsHidden })

	}
	addModel(providerName: ProviderName, modelName: string) {
		const { models } = this.state.settingsOfProvider[providerName]
		const existingIdx = models.findIndex(m => m.modelName === modelName)
		if (existingIdx !== -1) return // if exists, do nothing
		const newModels = [
			...models,
			{ modelName, type: 'custom', isHidden: false } as const
		]
		this.setSettingOfProvider(providerName, 'models', newModels)

		this._metricsService.capture('Add Model', { providerName, modelName })

	}
	deleteModel(providerName: ProviderName, modelName: string): boolean {
		const { models } = this.state.settingsOfProvider[providerName]
		const delIdx = models.findIndex(m => m.modelName === modelName)
		if (delIdx === -1) return false
		const newModels = [
			...models.slice(0, delIdx), // delete the idx
			...models.slice(delIdx + 1, Infinity)
		]
		this.setSettingOfProvider(providerName, 'models', newModels)

		this._metricsService.capture('Delete Model', { providerName, modelName })

		return true
	}

	// MCP Server State
	private _setMCPUserStateOfName = async (newStates: MCPUserStateOfName) => {
		const newState: VoidSettingsState = {
			...this.state,
			mcpUserStateOfName: {
				...this.state.mcpUserStateOfName,
				...newStates
			}
		};
		this.state = _validatedModelState(newState);
		await this._storeState();
		this._onDidChangeState.fire();
		this._metricsService.capture('Set MCP Server States', { newStates });
	}

	addMCPUserStateOfNames = async (newMCPStates: MCPUserStateOfName) => {
		const { mcpUserStateOfName: mcpServerStates } = this.state
		const newMCPServerStates = {
			...mcpServerStates,
			...newMCPStates,
		}
		await this._setMCPUserStateOfName(newMCPServerStates)
		this._metricsService.capture('Add MCP Servers', { servers: Object.keys(newMCPStates).join(', ') });
	}

	removeMCPUserStateOfNames = async (serverNames: string[]) => {
		const { mcpUserStateOfName: mcpServerStates } = this.state
		const newMCPServerStates = {
			...mcpServerStates,
		}
		serverNames.forEach(serverName => {
			if (serverName in newMCPServerStates) {
				delete newMCPServerStates[serverName]
			}
		})
		await this._setMCPUserStateOfName(newMCPServerStates)
		this._metricsService.capture('Remove MCP Servers', { servers: serverNames.join(', ') });
	}

	setMCPServerState = async (serverName: string, state: MCPUserState) => {
		const { mcpUserStateOfName } = this.state
		const newMCPServerStates = {
			...mcpUserStateOfName,
			[serverName]: state,
		}
		await this._setMCPUserStateOfName(newMCPServerStates)
		this._metricsService.capture('Update MCP Server State', { serverName, state });
	}

	private _isRefreshingCodeenGateway = false

	refreshCodeenGateway = async (): Promise<void> => {
		if (this._isRefreshingCodeenGateway) return
		this._isRefreshingCodeenGateway = true
		try {
			const codeenConfig = this.state.settingsOfProvider.codeen
			const baseEndpoint = (codeenConfig.endpoint || defaultProviderSettings.codeen.endpoint)
				.replace(/\/chat\/completions\/?$/i, '')
				.replace(/\/+$/, '')

			let deviceId = this.state.globalSettings.codeenDeviceId
			if (!deviceId) {
				deviceId = generateUuid()
			}
			let deviceToken = this.state.globalSettings.codeenDeviceToken
			let stateChanged = deviceId !== this.state.globalSettings.codeenDeviceId

			// 1. Optional V1 device registration (falls back silently to built-in apiKey if 404/offline)
			if (!deviceToken) {
				try {
					const authRes = await fetch(`${baseEndpoint}/auth/device`, {
						method: 'POST',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify({
							device_id: deviceId,
							app_version: '1.5.0',
							os: typeof process !== 'undefined' ? process.platform : 'unknown',
							arch: typeof process !== 'undefined' ? process.arch : 'unknown',
						}),
					})
					if (authRes.ok) {
						const authData = await authRes.json() as { token?: string }
						if (authData?.token && typeof authData.token === 'string') {
							deviceToken = authData.token
							stateChanged = true
						}
					}
				} catch {
					// Server V1 /auth/device not deployed yet or offline — continue with fallback apiKey
				}
			}

			const bearerToken = deviceToken || codeenConfig.apiKey || defaultProviderSettings.codeen.apiKey
			const headers: Record<string, string> = bearerToken ? { 'Authorization': `Bearer ${bearerToken}` } : {}

			// 2. Dynamic catalog sync (GET /v1/models)
			let nextDynamicModels = this.state.globalSettings.codeenDynamicModels ?? {}
			let nextCodeenModels: VoidStatefulModelInfo[] | undefined
			try {
				const modelsRes = await fetch(`${baseEndpoint}/models`, { method: 'GET', headers })
				if (modelsRes.ok) {
					const payload = await modelsRes.json() as { data?: Array<{ id?: string; codeen?: Partial<CodeenDynamicModelMeta> }> }
					const items = Array.isArray(payload?.data) ? payload.data : []
					const parsedMeta: Record<string, CodeenDynamicModelMeta> = {}
					const orderedList: Array<{ id: string; order: number }> = []

					for (const item of items) {
						const id = item?.id?.trim()
						if (!id) continue
						const meta = item?.codeen
						if (meta && meta.enabled === false) continue
						const fullMeta: CodeenDynamicModelMeta = {
							id,
							display_name: meta?.display_name || id,
							description: meta?.description,
							badge: meta?.badge ?? null,
							tier: meta?.tier,
							order: typeof meta?.order === 'number' ? meta.order : 999,
							enabled: true,
							context_window: meta?.context_window,
							max_output_tokens: meta?.max_output_tokens,
							supports_tools: meta?.supports_tools,
							supports_vision: meta?.supports_vision,
							supports_reasoning: meta?.supports_reasoning,
							reasoning_efforts: meta?.reasoning_efforts,
							default_effort: meta?.default_effort,
							credit_multiplier: meta?.credit_multiplier,
						}
						parsedMeta[id] = fullMeta
						orderedList.push({ id, order: fullMeta.order ?? 999 })
					}

					if (orderedList.length > 0) {
						orderedList.sort((a, b) => a.order - b.order)
						nextDynamicModels = parsedMeta
						setCodeenDynamicModels(parsedMeta)
						nextCodeenModels = orderedList.map(m => ({ modelName: m.id, type: 'autodetected' as const, isHidden: false }))
						stateChanged = true
					}
				}
			} catch {
				// Keep cached catalog when offline
			}

			// 3. Usage / double-window quota sync (GET /v1/usage)
			let nextQuota: CodeenQuotaState | null | undefined = this.state.globalSettings.codeenQuota
			try {
				const usageRes = await fetch(`${baseEndpoint}/usage`, { method: 'GET', headers })
				if (usageRes.ok) {
					const usageData = await usageRes.json() as Partial<CodeenQuotaState>
					if (usageData && typeof usageData.effective_remaining_pct === 'number' && usageData.short_window && usageData.long_window) {
						nextQuota = {
							plan_name: usageData.plan_name || 'Codeen Free',
							effective_remaining_pct: usageData.effective_remaining_pct,
							limiting_window: usageData.limiting_window || 'short',
							short_window: usageData.short_window,
							long_window: usageData.long_window,
							updated_at: Date.now(),
						}
						stateChanged = true
					}
				}
			} catch {
				// Server V1 /usage not deployed yet or offline
			}

			if (stateChanged) {
				const nextSettingsOfProvider: SettingsOfProvider = (nextCodeenModels || deviceToken)
					? {
						...this.state.settingsOfProvider,
						codeen: {
							...this.state.settingsOfProvider.codeen,
							...(nextCodeenModels ? { models: nextCodeenModels } : {}),
							...(deviceToken ? { apiKey: deviceToken } : {}),
						},
					}
					: this.state.settingsOfProvider

				const nextState: VoidSettingsState = {
					...this.state,
					settingsOfProvider: nextSettingsOfProvider,
					globalSettings: {
						...this.state.globalSettings,
						codeenDeviceId: deviceId,
						codeenDeviceToken: deviceToken,
						codeenDynamicModels: nextDynamicModels,
						codeenQuota: nextQuota,
					},
				}
				this.state = _validatedModelState(nextState)
				await this._storeState()
				this._onDidChangeState.fire()
			}
		} finally {
			this._isRefreshingCodeenGateway = false
		}
	}

	updateCodeenQuotaFromHeaders = (headers: { remainingPct?: number; shortPct?: number; longPct?: number; resetAt?: string; limiting?: string }) => {
		const current = this.state.globalSettings.codeenQuota
		if (!current) return
		const shortPct = typeof headers.shortPct === 'number' ? headers.shortPct : current.short_window.remaining_pct
		const longPct = typeof headers.longPct === 'number' ? headers.longPct : current.long_window.remaining_pct
		const effectivePct = typeof headers.remainingPct === 'number' ? headers.remainingPct : Math.min(shortPct, longPct)
		const updated: CodeenQuotaState = {
			...current,
			effective_remaining_pct: effectivePct,
			limiting_window: headers.limiting ?? current.limiting_window,
			short_window: {
				...current.short_window,
				remaining_pct: shortPct,
				reset_at: headers.resetAt ?? current.short_window.reset_at,
			},
			long_window: {
				...current.long_window,
				remaining_pct: longPct,
			},
			updated_at: Date.now(),
		}
		this.state = {
			...this.state,
			globalSettings: {
				...this.state.globalSettings,
				codeenQuota: updated,
			},
		}
		this._onDidChangeState.fire()
	}

}


registerSingleton(IVoidSettingsService, VoidSettingsService, InstantiationType.Eager);
