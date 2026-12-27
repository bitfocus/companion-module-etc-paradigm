const FakeProcessor = require('./fake-processor')
const Paradigm = require('../paradigm')
const ParadigmWeb = require('../paradigm-web')

describe('ParadigmWeb', () => {
	let processor, device

	beforeEach(async () => {
		processor = new FakeProcessor()
		await processor.start()
		device = new ParadigmWeb(processor.host)
		device.settleTime = 0
	})
	afterEach(() => processor.stop())

	test('the JSON client recognizes firmware 4 and later', async () => {
		await expect(new Paradigm(processor.host).checkFirmware()).rejects.toMatchObject({ code: 'WEB_INTERFACE' })
	})

	test('reads every object with its state', async () => {
		const info = await device.getAllInfo()

		expect(info.system).toMatchObject({ processor_name: 'My School', current_time: '01:01pm UTC-05:00', stations: [] })
		expect(info.presets).toEqual([
			{ id: 'auditorium_house_full', name: 'House Full', space: 'Auditorium', state: 'Deactivated' },
			{ id: 'night_day', name: 'Night & Day', space: 'Auditorium', state: 'Activated' },
			{ id: 'director_s', name: "Director's", space: 'Auditorium', state: 'Altered' },
			{ id: 'lobby_house_full', name: 'House Full', space: 'Lobby', state: 'Deactivated' },
		])
		expect(info.macros.map((each) => [each.id, each.state])).toEqual([['record_lockout', 1], ['panic', 0]])
		expect(info.overrides.map((each) => [each.id, each.state])).toEqual([['work_lights_on_off', false], ['panic', true]])
		expect(info.sequences).toEqual([])
		expect(info.spaces.Lobby).toBe('Lobby')
	})

	test('reading never presses a button', async () => {
		await device.getAllInfo()
		await device.getControlStatus()
		expect(processor.pressed).toEqual([])
	})

	test('sees changes made elsewhere, in one session', async () => {
		await device.getAllInfo()
		processor.tree.Auditorium.Preset['House Full'] = 'Activated'
		expect((await device.getControlStatus()).presets.auditorium_house_full).toBe('Activated')
		expect(processor.sessionCount).toBe(1)
	})

	test('reads again when there is only one item in the tree', async () => {
		processor.tree = { Macros: { Macro: { PANIC: 'Off' } } }
		await device.getAllInfo()
		processor.tree.Macros.Macro.PANIC = 'On'
		expect((await device.getControlStatus()).macros).toEqual({ panic: 1 })
	})

	test('ignores tree items without a known list', async () => {
		processor.tree.Unknown = {}
		expect((await device.getAllInfo()).macros).toHaveLength(2)
	})

	test('presses the right button, also when names are shared', async () => {
		await device.runPresetAction('activate', 'lobby_house_full')
		await device.runPresetAction('deactivate', 'night_day')
		await device.runPresetAction('record', 'director_s')
		await device.runOverridesAction('activate', 'work_lights_on_off')
		await device.runOverridesAction('deactivate', 'panic')

		expect(processor.pressed).toEqual([
			'Preset House Full: Activate',
			'Preset Night & Day: Deactivate',
			"Preset Director's: Record",
			'Override Work Lights on/off: Enable',
			'Override PANIC: Disable',
		])
		expect(processor.tree.Lobby.Preset['House Full']).toBe('Activated')
		expect(processor.tree.Auditorium.Preset['House Full']).toBe('Deactivated')
	})

	test('macros return their new state, and are left alone when already in it', async () => {
		expect(await device.runMacroAction('on', 'panic')).toEqual({ state: 1 })
		expect(await device.runMacroAction('on', 'panic')).toEqual({ state: 1 })
		expect(await device.runMacroAction('off', 'panic')).toEqual({ state: 0 })
		expect(processor.pressed).toEqual(['Macro PANIC: On', 'Macro PANIC: Off'])
	})

	test('handles many presses at the same time', async () => {
		await Promise.all([
			device.runPresetAction('activate', 'director_s'),
			device.runMacroAction('on', 'panic'),
			device.getControlStatus(),
			device.runOverridesAction('activate', 'work_lights_on_off'),
			device.getControlStatus(),
		])
		expect(processor.pressed.sort()).toEqual(["Macro PANIC: On", 'Override Work Lights on/off: Enable', "Preset Director's: Activate"])
	})

	test('opens a new session when the old one has expired', async () => {
		await device.getAllInfo()
		processor.expireSessions()
		expect((await device.getControlStatus()).macros.record_lockout).toBe(1)
		processor.expireSessions()
		await device.runMacroAction('on', 'panic')
		expect(processor.pressed).toEqual(['Macro PANIC: On'])
	})

	test('recovers after an outage', async () => {
		await device.getAllInfo()
		processor.failing = true
		await expect(device.getControlStatus()).rejects.toThrow('HTTP status 500')
		processor.failing = false
		expect((await device.getControlStatus()).macros.panic).toBe(0)
	})

	test('a failed press is reported and never repeated', async () => {
		await device.getAllInfo()
		const send = device.send.bind(device)
		let attempts = 0
		device.send = (events) => {
			if (events.includes('signal=user') || events.includes('signal=load')) return send(events)
			attempts++
			return Promise.reject(new Error('Connection lost'))
		}
		await expect(device.runPresetAction('activate', 'director_s')).rejects.toThrow('Connection lost')
		expect(attempts).toBe(1)
	})

	test('explains what is wrong', async () => {
		await expect(device.runPresetAction('activate', 'gone')).rejects.toThrow('"gone" was not found')
		await expect(device.runMacroAction('cancel', 'panic')).rejects.toThrow('no "Cancel" button at the moment (available: On)')
		await expect(device.runChannelsAction('set_level', '1', 50)).rejects.toThrow('not available')
		processor.confirms = true
		await expect(device.runPresetAction('record', 'director_s')).rejects.toThrow('asked for confirmation')
		expect(await device.runPresetAction('nonsense', 'director_s')).toBe(false)
	})

	test('explains when a login is needed', async () => {
		processor.loginRequired = true
		await expect(device.getAllInfo()).rejects.toThrow('may require a login')
	})
})
