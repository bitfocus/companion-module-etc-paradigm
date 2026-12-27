const { InstanceBase, Regex, runEntrypoint, InstanceStatus } = require('@companion-module/base')
const UpgradeScripts = require('./upgrades')
const UpdateActions = require('./actions')
const UpdateFeedbacks = require('./feedbacks')
const UpdateVariableDefinitions = require('./variables')
const Paradigm = require('./paradigm')
const ParadigmWeb = require('./paradigm-web')
const ParadigmOutput = require('./paradigm-output')

const RECONNECT_INTERVAL = 10000
// Reading a universe takes the processor about half a second
const MIN_OUTPUT_INTERVAL = 2000

class ModuleInstance extends InstanceBase {
	constructor(internal) {
		super(internal)
	}

	async init(config) {
		this.config = config

		this.deviceInfo = {}

		this.CHOICES_MACROS = []
		this.CHOICES_PRESETS = []
		this.CHOICES_WALLS = []
		this.CHOICES_SEQUENCES = []
		this.CHOICES_CHANNELS = []
		this.CHOICES_OVERRIDES = []


		this.updateStatus(InstanceStatus.Ok)


		this.connect()
	}

	/**
	 * Connecting can take several seconds. Companion waits for init and configUpdated, and settings
	 * that are saved during init are lost, so neither of them waits for this.
	 */
	connect() {
		const connecting = (async () => {
			await this.initDevice()
			// The settings were changed again in the meantime
			if (this.connecting === connecting) await this.updateDefinitions()
		})()
		this.connecting = connecting
		connecting.catch((error) => this.log('error', 'Connecting failed: ' + error.message))
	}

	async updateDefinitions() {
		await this.updateVariableDefinitions() // export variable definitions

		this.updateActions() // export actions
		this.updateFeedbacks() // export feedbacks
	}

	async initDevice() {
		if (this.config.host === undefined) {
			return
		}
		let device
		try {
			this.updateStatus('connecting', 'Connecting')
			device = this.device = new Paradigm(this.config.host)

			try {
				await device.checkFirmware()
			} catch (error) {
				if (error.code !== 'WEB_INTERFACE') throw error
				if (this.device !== device) return
				this.log('debug', 'Firmware 4 or later detected, using the web interface')
				device = this.device = new ParadigmWeb(this.config.host)
			}

			const deviceInfo = await device.getAllInfo()
			// The connection was removed or reconfigured in the meantime
			if (this.device !== device) return

			this.deviceInfo = deviceInfo
			this.updateStatus('ok')
			this.pollFailed = false
			this.lastError = undefined

			// Start polling
			this.subscribeToDevice()
			this.subscribeToOutputs()
		} catch (error) {
			if (device && this.device !== device) return

			if (error.message === 'This operation was aborted' || error.name === 'TimeoutError') {
				this.updateStatus(InstanceStatus.Disconnected)
			} else {
				this.updateStatus(InstanceStatus.ConnectionFailure, error.message)
				// Do not repeat the same message on every attempt
				if (this.lastError !== error.message) this.log('error', 'Network error: ' + error.message)
				this.lastError = error.message
			}
			
			this.device = undefined
			this.deviceInfo = {}
			this.unsubscribeToDevice()

			// Keep trying, for when Companion starts before the processor or the network does
			this.poll = setTimeout(async () => {
				await this.initDevice()
				if (this.device) await this.updateDefinitions()
			}, RECONNECT_INTERVAL)
			return
		}
	}

	async subscribeToDevice() {
		const device = this.device
		try {
			await this.getStates()
			// The connection was removed or reconfigured during the request
			if (this.device !== device) return

			if (this.pollFailed) {
				this.pollFailed = false
				this.updateStatus('ok')
			}
		} catch (error) {
			if (this.device !== device) return

			if (!this.pollFailed) {
				this.pollFailed = true
				this.log('error', 'Polling error: ' + error.message)
				this.updateStatus(InstanceStatus.ConnectionFailure, error.message)
			}
		}

		this.poll = setTimeout(() => this.subscribeToDevice(), this.config.pollFrequency)
	}

	/** Output levels are polled apart from the rest, because they take much longer to read. */
	async subscribeToOutputs() {
		clearTimeout(this.outputPoll)
		this.outputs = undefined
		const groups = this.getOutputGroups()
		if (!groups.length || !(this.device instanceof ParadigmWeb)) return

		const outputs = (this.outputs = new ParadigmOutput(this.config.host, groups))
		let lastError
		const poll = async () => {
			let levels = {}
			let interval = Math.max(this.config.pollFrequency, MIN_OUTPUT_INTERVAL)
			try {
				levels = await outputs.getLevels()
				lastError = undefined
			} catch (error) {
				if (this.outputs === outputs && lastError !== error.message) {
					this.log('error', 'Output levels: ' + error.message)
				}
				lastError = error.message
				interval = RECONNECT_INTERVAL
			}
			// The connection was removed or reconfigured during the request
			if (this.outputs !== outputs) return

			// Show that a level is unknown, rather than the last one
			this.setVariableValues(Object.fromEntries(groups.map(({ id }) => [`output_${id}_level`, levels[id] ?? '?'])))
			this.checkFeedbacks()
			this.outputPoll = setTimeout(poll, interval)
		}
		await poll()
	}

	getOutputGroups() {
		try {
			return ParadigmOutput.parseGroups(this.config?.outputGroups)
		} catch (error) {
			this.log('error', 'Output Groups setting: ' + error.message)
			return []
		}
	}

	unsubscribeToDevice() {
		clearTimeout(this.poll)
		clearTimeout(this.outputPoll)
		this.outputs = undefined
	}

	// When module gets deleted
	async destroy() {
		this.unsubscribeToDevice()
		this.connecting = undefined
		this.device = undefined
		this.deviceInfo = {}

		this.log('debug', 'destroy')
	}

	async configUpdated(config) {
		this.config = config

		this.unsubscribeToDevice()
		// The lists of presets, macros etc. come from the processor, so they are updated as well
		this.connect()
	}

	// Return config fields for web config
	getConfigFields() {
		return [
			{
				type: 'textinput',
				id: 'host',
				label: 'Target IP',
				width: 8,
				regex: Regex.IP
			},
			{
				id: 'pollFrequency',
				type: 'number',
				label: 'Polling Time (ms)',
				default: 5000,
				min: 200,
				max: 10000
			},
			{
				id: 'outputGroups',
				type: 'textinput',
				label: 'Output Groups (firmware 4 and later)',
				tooltip: 'Shows if the Paradigm is sending levels to these addresses. Name: universe/addresses, separated by ;',
				default: '',
				width: 12
			}
		]
	}

	async getStates() {
		const result = await this.device.getControlStatus()

		let variableValues = {}
		this.device.features.filter(each => each !== 'channels' && each !== 'system' && each !== 'spaces').forEach(each => {
			variableValues = this.buildVariablesValuesFromControlStatus(result[each], variableValues, each.slice(0, -1), 'state', '_state')
		})
		variableValues = this.buildVariablesValuesFromControlStatus(result.channels, variableValues, 'channel', 'level', '_level')
		this.setVariableValues(variableValues)
		this.checkFeedbacks()
	}

	//TODO: Refactor this
	buildVariablesValuesFromControlStatus(info, variables, feature, text = 'name', ending = '_label') {
		let total
		if (Array.isArray(info)) {
			total = info.length
		} else {
			total = Object.keys(info).length
		}

		const keys = Object.keys(info)

		for (let index = 0; index < total; index++) {
			// variables[`${feature}_${index + 1}${ending}`] = info[index][text]
			variables[`${feature}_${keys[index]}${ending}`] = info[keys[index]]
		}
		return variables
	}

	setupChoices() {
		this.CHOICES_MACROS = []
		this.CHOICES_PRESETS = []
		this.CHOICES_WALLS = []
		this.CHOICES_SEQUENCES = []
		this.CHOICES_CHANNELS = []
		this.CHOICES_OVERRIDES = []

		const isDeviceLoaded = Object.keys(this.deviceInfo).length

		if (isDeviceLoaded) {
			this.CHOICES_MACROS = this.buildChoices(this.deviceInfo.macros)
			this.CHOICES_PRESETS = this.buildChoicesWithSpaces(this.deviceInfo.presets, this.deviceInfo.spaces)
			this.CHOICES_WALLS = this.buildChoices(this.deviceInfo.walls)
			this.CHOICES_SEQUENCES = this.buildChoices(this.deviceInfo.sequences)
			this.CHOICES_CHANNELS = this.buildChoicesWithSpaces(this.deviceInfo.channels, this.deviceInfo.spaces)
			this.CHOICES_OVERRIDES = this.buildChoices(this.deviceInfo.overrides)
		} else {
			this.CHOICES_MACROS = this.buildChoices([], 'Macro', 1024 )
			this.CHOICES_PRESETS = this.buildChoices([], 'Preset', 1024 )
			this.CHOICES_WALLS = this.buildChoices([], 'Wall', 128 )
			this.CHOICES_SEQUENCES = this.buildChoices([], 'Sequence', 512 )
			this.CHOICES_CHANNELS = this.buildChoices([], 'Channel', 1024 )
			this.CHOICES_OVERRIDES = this.buildChoices([], 'Override', 1024 )
		}
	}

	buildChoices(info, feature = '', count = 0) {
		const variables = []
		let total
		if (Array.isArray(info)) {
			total = info.length
		} else {
			total = Object.keys(info).length
		}

		if (count) {
			total = count
		}

		if (feature === '') {
			for (let index = 0; index < total; index++) {
				variables.push({
					id: `${info[index].id}`,
					label: info[index].name,
				})
			}
		} else {
			for (let index = 0; index < total; index++) {
				variables.push({
					id: `${index}`,
					label: `${feature} ${index + 1}`,
				})
			}
		}
		
		
		return variables
	}

	buildChoicesWithSpaces(info, spaces) {
		const variables = []
		let total = info.length

		for (let index = 0; index < total; index++) {
			variables.push({
				id: `${info[index].id}`,
				label: `${spaces[info[index].space]}: ${info[index].name}`,
			})
		}
		
		return variables
	}

	updateActions() {
		UpdateActions(this)
	}

	updateFeedbacks() {
		UpdateFeedbacks(this)
	}

	updateVariableDefinitions() {
		return UpdateVariableDefinitions(this)
	}
}

runEntrypoint(ModuleInstance, UpgradeScripts)
