const ParadigmOutput = require('../paradigm-output')
const FakeProcessor = require('./fake-processor')
const { parseGroups } = ParadigmOutput

describe('parseGroups', () => {
	test('reads names, single addresses and ranges', () => {
		expect(parseGroups(' House Lights: 101/1-40,101/45 ;Stage:2/1-512; ')).toEqual([
			{ id: 'house_lights', name: 'House Lights', ranges: [{ universe: 101, from: 1, to: 40 }, { universe: 101, from: 45, to: 45 }] },
			{ id: 'stage', name: 'Stage', ranges: [{ universe: 2, from: 1, to: 512 }] },
		])
		expect(parseGroups(undefined)).toEqual([])
	})
	test.each(['House', 'House:', ': 1/1', 'A: 1/0', 'A: 1/9-5', 'A: 1/1-513', 'A: 1', 'A: 1/1; a: 1/2'])('refuses "%s"', (setting) => {
		expect(() => parseGroups(setting)).toThrow()
	})
})

describe('getLevels', () => {
	let processor
	beforeEach(async () => {
		processor = new FakeProcessor()
		await processor.start()
	})
	afterEach(() => processor.stop())
	const open = (setting) => new ParadigmOutput(processor.host, parseGroups(setting))

	test.each(['A: 1/5', 'A: 2/5', 'A: 101/5'])('reads fresh levels when only one universe is used (%s)', async (setting) => {
		const output = open(setting)
		const universe = setting.match(/\d+/)[0]
		for (const [value, percent] of [[255, 100], [0, 0], [77, 30]]) {
			processor.levels[universe][5] = [value, 'paradigm']
			expect(await output.getLevels()).toEqual({ a: percent })
		}
		expect(processor.sessionCount).toBe(1)
	})

	test('opens a new session after the old one has expired', async () => {
		const output = open('A: 2/5')
		await output.getLevels()
		processor.expireSessions()
		processor.levels[2][5] = [255, 'paradigm']
		expect(await output.getLevels()).toEqual({ a: 100 })
	})

	test('explains a universe that does not exist, and a page that needs a login', async () => {
		await expect(open('A: 7/1').getLevels()).rejects.toThrow('universe 7 was not found')
		processor.loginRequired = true
		await expect(open('A: 1/1').getLevels()).rejects.toThrow('may require a login')
	})

	test('never sends anything but opening the view and choosing a universe', async () => {
		const output = open('A: 1/1, 2/1, 101/1')
		await output.getLevels()
		await output.getLevels()
		expect(new Set(processor.requests.map((each) => each.get('signal')))).toEqual(new Set(['load', 's3', 's1']))
	})
})
