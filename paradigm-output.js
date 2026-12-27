/**
 * Output levels for Paradigm firmware 4 and later.
 *
 * Reads the Universe View of the processor's web interface: a table with the level of
 * all 512 addresses of one universe at a time, coloured by the source that is in control.
 * It has a session of its own, so that it never delays the buttons in ./paradigm-web.js.
 */
const { WebClient, SessionError, text } = require('./paradigm-web')

// Colour of an address that is controlled by the Paradigm itself ("Architectural Level"),
// and not by for example a console
const PARADIGM_COLOUR = '#8cadcc'

class ParadigmOutput extends WebClient {
	/** @param groups result of parseGroups */
	constructor(host, groups) {
		super(host)
		this.groups = groups
	}

	/** Highest level, from 0 to 100, that the Paradigm gives to an address of each group. */
	async getLevels() {
		return this.exclusive(() =>
			this.withSession(async () => {
				const highest = Object.fromEntries(this.groups.map((group) => [group.id, 0]))
				for (const universe of new Set(this.groups.flatMap((group) => group.ranges.map((range) => range.universe)))) {
					await this.selectUniverse(universe)
					for (const { id, ranges } of this.groups) {
						for (const range of ranges.filter((each) => each.universe === universe)) {
							for (const cell of this.session.cells.slice(range.from - 1, range.to)) {
								if (cell.colour === PARADIGM_COLOUR) highest[id] = Math.max(highest[id], cell.level)
							}
						}
					}
				}
				return Object.fromEntries(Object.entries(highest).map(([id, level]) => [id, Math.round((level / 255) * 100)]))
			}),
		)
	}

	/** Levels are sent when a universe is selected, so select another one first if it is already open. */
	async selectUniverse(universe) {
		const { options } = this.session
		const option = options.find((each) => each.universe === universe)
		if (!option) throw new Error(`sACN universe ${universe} was not found on the processor`)
		if (this.session.open === option) {
			const other = options.find((each) => each !== option)
			if (other) await this.selectOption(other)
		}
		await this.selectOption(option)
	}

	async selectOption(option) {
		const { select, open } = this.session
		if (open === option) return
		const reply = await this.send(`signal=${select.signal}&${select.id}=${option.value}&type=change`)
		if (!reply.includes(`'${option.title}'`)) throw new SessionError(`The processor did not show ${option.title}`)
		this.session.open = option
		this.readChanges(reply)
	}

	async openSession() {
		const { script, ...session } = await this.loadPage('/status')

		const [, id, signal, list] =
			script.match(/<select id="(\w+)"[^>]*?_p_\.update\(o,\\?'(s\w+)\\?'[^>]*>((?:<option.*?<\/option>)+)<\/select>/s) ?? []
		const cells = [
			...script.matchAll(/<div id="(\w+)"[^>]*class="cell value-cell[^>]*><span[^>]*><span id="(\w+)"/g),
		].map((match) => ({ id: match[1], textId: match[2], level: 0, colour: '' }))
		if (!id || cells.length !== 512) {
			throw new Error('The Universe View of the Paradigm web interface is not available. It may require a login')
		}

		const options = [...list.matchAll(/<option value="(\d+)"[^>]*>(.*?)<\/option>/g)].map((match) => {
			const title = text(match[2]).replace(/ \(.*\)$/, '')
			return { value: match[1], title, universe: Number(title.match(/^sACN Universe (\d+)$/)?.[1]) }
		})
		this.session = { ...session, select: { id, signal }, cells, options, open: options[0] }

		// Levels are only sent while the Universe View is the page being shown
		const menu = await this.send('signal=load')
		const tab = [...menu.split('Universe View')[0].matchAll(/_p_\.update\(o,\\?'(s\w+)\\?'/g)].pop()?.[1]
		if (!tab || !menu.includes('Universe View')) throw new Error('The Paradigm web interface has no Universe View')
		this.readChanges(await this.send(`signal=${tab}&type=click&button=1`))
	}

	/** The processor only sends what is different from the previous reply. */
	readChanges(reply) {
		const elements = Object.fromEntries(
			[...reply.matchAll(/var (j\d+)=Wt4_4_0\.\$\('(\w+)'\)/g)].map((match) => [match[1], match[2]]),
		)
		const colours = {}
		for (const match of reply.matchAll(/\b(j\d+)\.style\.backgroundColor='([^']*)'/g)) colours[elements[match[1]]] = match[2]
		const levels = {}
		for (const match of reply.matchAll(/setHtml\((j\d+),\s*'(\d+)'/g)) levels[elements[match[1]]] = Number(match[2])

		for (const cell of this.session.cells) {
			if (cell.id in colours) cell.colour = colours[cell.id].toLowerCase()
			if (cell.textId in levels) cell.level = levels[cell.textId]
		}
	}
}

/**
 * Parse the setting for output groups, for example
 * "House: 101/1-40, 101/45; Stage: 2/1-512"
 */
function parseGroups(setting) {
	const groups = []
	for (const part of (setting ?? '').split(';')) {
		if (!part.trim()) continue
		const [, name, list] = part.match(/^\s*([^:]+?)\s*:(.*)$/s) ?? []
		const id = (name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
		if (!id) throw new Error(`"${part.trim()}" must look like "Name: universe/address-address"`)
		if (groups.some((each) => each.id === id)) throw new Error(`"${name}" is in the list twice`)

		const ranges = list.split(',').map((each) => {
			const match = each.match(/^\s*(\d+)\s*\/\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/)
			const [universe, from, to] = match ? [match[1], match[2], match[3] ?? match[2]].map(Number) : []
			if (!match || from < 1 || to < from || to > 512) {
				throw new Error(`"${each.trim()}" in "${name}" must look like "universe/address-address"`)
			}
			return { universe, from, to }
		})
		groups.push({ id, name, ranges })
	}
	return groups
}

module.exports = ParadigmOutput
module.exports.parseGroups = parseGroups
