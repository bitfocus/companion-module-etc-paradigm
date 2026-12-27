/**
 * The whole module against a simulated processor, with only Companion itself replaced.
 */
const { runEntrypoint } = require('@companion-module/base')
const http = require('node:http')
const FakeProcessor = require('./fake-processor')

jest.mock('@companion-module/base', () => {
	class InstanceBase {
		variables = {}
		log = jest.fn()
		updateStatus = jest.fn()
		checkFeedbacks = jest.fn()
		setActionDefinitions = (definitions) => (this.actions = definitions)
		setFeedbackDefinitions = (definitions) => (this.feedbacks = definitions)
		setVariableDefinitions = (definitions) => (this.definitions = definitions)
		setVariableValues = (values) => Object.assign(this.variables, values)
		getVariableValue = (id) => this.variables[id]
	}
	return { ...jest.requireActual('@companion-module/base'), InstanceBase, runEntrypoint: jest.fn() }
})
require('../main')
const Module = runEntrypoint.mock.calls[0][0]

const waitFor = async (check) => {
	for (let i = 0; i < 200 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 20))
	expect(check()).toBe(true)
}

describe('firmware 4 and later', () => {
	let processor, instance

	beforeEach(async () => {
		processor = new FakeProcessor()
		await processor.start()
		instance = new Module()
	})
	afterEach(async () => {
		await instance.destroy()
		await processor.stop()
	})

	const start = async (config) => {
		await instance.init({ host: processor.host, pollFrequency: 20, ...config })
		await instance.connecting
	}
	const connect = () => start()

	test('fills the lists, and defines every variable it sets', async () => {
		await connect()
		expect(instance.updateStatus).toHaveBeenLastCalledWith('ok')
		expect(instance.actions.changeMacroState.options[0]).toMatchObject({
			default: 'record_lockout',
			choices: [
				{ id: 'record_lockout', label: 'Record Lockout' },
				{ id: 'panic', label: 'PANIC' },
			],
		})
		expect(instance.actions.activateDeactivatePreset.options[0].choices[0].label).toBe('Auditorium: House Full')
		expect(instance.definitions).toContainEqual({ name: 'Preset Night & Day state', variableId: 'preset_night_day_state' })

		await waitFor(() => instance.checkFeedbacks.mock.calls.length > 2)
		const defined = instance.definitions.map((each) => each.variableId)
		expect(Object.keys(instance.variables).filter((each) => !defined.includes(each))).toEqual([])
	})

	test('buttons work, and feedbacks follow changes made elsewhere', async () => {
		await connect()
		const active = (feedback, options) => instance.feedbacks[feedback].callback({ options })
		const night = { presetID: 'night_day', checkState: 'Activated' }
		expect(active('presetState', night)).toBe(true)

		processor.tree.Auditorium.Preset['Night & Day'] = 'Deactivated'
		await waitFor(() => !active('presetState', night))

		await instance.actions.changeMacroState.callback({ options: { macroID: 'panic', wantedState: 'on' } })
		expect(active('macroState', { macroID: 'panic', checkState: 1 })).toBe(true)

		await instance.actions.changeOverridesState.callback({ options: { overrideID: 'panic', wantedState: 'deactivate' } })
		expect(active('overRideState', { overrideID: 'panic', checkState: false })).toBe(true)
		expect(processor.pressed).toEqual(['Macro PANIC: On', 'Override PANIC: Disable'])
	})

	test('fills the lists after the address is entered', async () => {
		await instance.init({ pollFrequency: 20 })
		await instance.configUpdated({ host: processor.host, pollFrequency: 20 })
		await instance.connecting
		expect(instance.actions.changeMacroState.options[0].choices).toHaveLength(2)
	})

	describe('output groups', () => {
		const outputGroups = 'House: 101/457-501, 101/507-512; Stage: 1/1-388, 2/389-480'
		const active = (outputID, minLevel = 1) => instance.feedbacks.outputState.callback({ options: { outputID, minLevel } })
		const level = (id) => instance.variables[`output_${id}_level`]
		beforeEach(() => {
			processor.levels[101][457] = [128, 'paradigm']
			processor.levels[101][401] = [255, 'paradigm'] // work light, in no group
		})

		test('follow the levels in their own addresses', async () => {
			await start({ outputGroups })
			await waitFor(() => level('house') === 50)
			expect([level('stage'), active('house'), active('house', 51), active('stage')]).toEqual([0, true, false, false])
			expect(instance.feedbacks.outputState.options[0].choices).toEqual([
				{ id: 'house', label: 'House' },
				{ id: 'stage', label: 'Stage' },
			])
			const defined = instance.definitions.map((each) => each.variableId)
			expect(Object.keys(instance.variables).filter((each) => !defined.includes(each))).toEqual([])

			processor.levels[101][457] = [0, 'paradigm']
			processor.levels[2][480] = [255, 'paradigm']
			await waitFor(() => level('stage') === 100)
			expect([level('house'), active('house'), active('stage')]).toEqual([0, false, true])
		})

		test('do not count levels from a console', async () => {
			processor.levels[1][1] = [255, 'console']
			await start({ outputGroups })
			await waitFor(() => level('house') === 50)
			expect(level('stage')).toBe(0)
		})

		test('are unknown, not stale, while the processor does not answer', async () => {
			await start({ outputGroups })
			await waitFor(() => level('house') === 50)
			processor.failing = true
			await waitFor(() => level('house') === '?')
			expect(active('house')).toBe(false)
		})

		test('report a mistake in the setting, and leave the rest working', async () => {
			await start({ outputGroups: 'House 101/1' })
			expect(instance.log).toHaveBeenCalledWith('error', expect.stringContaining('Output Groups setting'))
			expect(instance.updateStatus).toHaveBeenLastCalledWith('ok')
		})
	})

	test('does not make Companion wait for the processor, and uses the last settings', async () => {
		let answer
		const slow = http.createServer((req, res) => (answer = () => res.end('<!DOCTYPE html>')))
		await new Promise((resolve) => slow.listen(0, '127.0.0.1', resolve))
		try {
			await instance.init({ host: `127.0.0.1:${slow.address().port}`, pollFrequency: 20 })
			await waitFor(() => answer !== undefined)
			await instance.configUpdated({ host: processor.host, pollFrequency: 20 })
			await instance.connecting
			answer()
			await new Promise((resolve) => setTimeout(resolve, 100))
			expect(instance.updateStatus).toHaveBeenLastCalledWith('ok')
			expect(instance.actions.changeMacroState.options[0].choices).toHaveLength(2)
		} finally {
			slow.closeAllConnections()
			await new Promise((resolve) => slow.close(resolve))
		}
	})

	test('stops when the connection is removed', async () => {
		await start({ outputGroups: 'House: 101/1' })
		await instance.destroy()
		await new Promise((resolve) => setTimeout(resolve, 50))
		const count = processor.requests.length
		await new Promise((resolve) => setTimeout(resolve, 100))
		expect(processor.requests.length).toBe(count)
	})
})

test('firmware 3: feedbacks follow changes made elsewhere', async () => {
	let state = 'Deactivated'
	const answers = {
		system: () => '{"processor_name":"P1","processor_number":1,"stations":[],}',
		presets: () => `[{"id":5,"name":"Full","space":1,"state":"${state}"}]`,
		spaces: () => '{"1":"House"}',
		control_status: () => `{"presets":{5:"${state}"},"sequences":{},"walls":{},"channels":{},"macros":{},"overrides":{}}`,
	}
	const server = http.createServer((req, res) => res.end((answers[req.url.split('/').pop()] ?? (() => '[]'))()))
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
	const instance = new Module()
	try {
		await instance.init({ host: `127.0.0.1:${server.address().port}`, pollFrequency: 20 })
		await instance.connecting
		const check = () => instance.feedbacks.presetState.callback({ options: { presetID: '5', checkState: 'Activated' } })
		expect(check()).toBe(false)
		state = 'Activated'
		await waitFor(check)
	} finally {
		await instance.destroy()
		server.closeAllConnections()
		await new Promise((resolve) => server.close(resolve))
	}
})
