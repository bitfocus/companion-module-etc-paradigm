/**
 * Client for Paradigm firmware 4 and later.
 *
 * Firmware 4 removed the /get and /do JSON endpoints. The processor's own web
 * interface is now a Wt (https://www.webtoolkit.eu/wt) application: the page is
 * built on the processor, and the browser only reports events such as "this tree
 * item was clicked" or "this button was clicked". This client opens a session the
 * way a browser does and reports the same events.
 *
 * It exposes the same methods as ./paradigm.js, and returns data in the same shape,
 * so that actions, feedbacks and variables do not need to know which one is in use.
 */

const FEATURES = ['system', 'macros', 'presets', 'sequences', 'channels', 'walls', 'overrides', 'spaces']

// Title of each list in the web interface -> feature name used by this module
const LISTS = {
	'Preset List': 'presets',
	'Macro List': 'macros',
	'Override List': 'overrides',
	'Sequence List': 'sequences',
	'Wall List': 'walls',
}

const PAGE_ID = 1

/** A session with the web interface. Classes that extend it add openSession(). */
class WebClient {
	constructor(host) {
		this.host = host
		this.url = `http://${host}/`
		// The first page takes about 3 seconds to build on a P-ACP
		this.connectTimeout = 15000
		this.requestTimeout = 5000

		this.session = undefined
		this.queue = Promise.resolve()
	}

	/** Run one thing at a time: a session can only have one list open. */
	exclusive(task) {
		const result = this.queue.then(task)
		this.queue = result.catch(() => {})
		return result
	}

	/** Run a task that only reads. If the session has expired, open a new one and try once more. */
	async withSession(task) {
		const isNew = !this.session
		try {
			if (isNew) await this.openSession()
			return await task()
		} catch (error) {
			this.session = undefined
			if (isNew || !(error instanceof SessionError)) throw error
			await this.openSession()
			return await task()
		}
	}

	/** Open a page the way a browser does. */
	async loadPage(path) {
		const page = await this.request(`${this.url}?_=${path}`, {}, this.connectTimeout)
		const wtd = page.match(/[?&]wtd=(\w+)/)?.[1]
		const sid = page.match(/&sid="\s*\+\s*(\d+)/)?.[1]
		if (!wtd || !sid) throw new Error('This device does not have a supported Paradigm web interface')

		const query = new URLSearchParams({
			wtd,
			sid,
			webGL: 'false',
			scrW: '1280',
			scrH: '800',
			tz: '0',
			htmlHistory: 'true',
			deployPath: '/',
			_: path,
			request: 'script',
			rand: `${Math.round(Math.random() * 1e6)}`,
		})
		const script = await this.request(`${this.url}?${query}`, {}, this.connectTimeout)

		return { wtd, script, ackId: lastAckId(script) }
	}

	async send(events) {
		const { wtd, ackId } = this.session
		const reply = await this.request(
			`${this.url}?wtd=${wtd}`,
			{
				method: 'POST',
				headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
				body: `request=jsupdate&${events}&ackId=${ackId}&pageId=${PAGE_ID}`,
			},
			this.requestTimeout,
		)
		if (/_p_\.quit\(|location\.reload\(/.test(reply)) throw new SessionError('The web session has expired')

		this.session.ackId = lastAckId(reply) ?? ackId
		return reply
	}

	async request(url, options, timeout) {
		const response = await fetch(url, { ...options, signal: AbortSignal.timeout(timeout) })
		if (response.status !== 200) throw new Error(`The processor answered with HTTP status ${response.status}`)
		return response.text()
	}
}

class Paradigm extends WebClient {
	constructor(host) {
		super(host)
		this.features = FEATURES
		// Time for the processor to act on a button before its state is read back
		this.settleTime = 300

		this.objects = undefined
	}

	// ---- Interface shared with ./paradigm.js ----

	async getAllInfo() {
		return this.exclusive(async () => {
			await this.refresh()

			const info = {
				system: {
					processor_name: this.session.project,
					processor_number: '',
					current_time: this.session.time,
					uptime: '',
					rack_status: '',
					stations: [],
				},
				channels: [],
				spaces: {},
			}
			for (const node of this.session.nodes) info.spaces[node.name] = node.name
			for (const feature of Object.values(LISTS)) {
				info[feature] = this.objects
					.filter((each) => each.feature === feature)
					.map(({ id, name, space, state }) => ({ id, name, space, state }))
			}
			return info
		})
	}

	async getControlStatus() {
		// Several buttons pressed together all ask for this. Share a read that has not started yet
		this.waitingStatus ??= this.exclusive(async () => {
			this.waitingStatus = undefined
			await this.refresh()

			const status = { channels: {} }
			for (const feature of Object.values(LISTS)) status[feature] = {}
			for (const { feature, id, state } of this.objects) status[feature][id] = state
			return status
		})
		return this.waitingStatus
	}

	async runPresetAction(state, id) {
		const labels = { activate: 'Activate', deactivate: 'Deactivate', record: 'Record' }
		if (!labels[state]) return false
		return this.press('presets', id, labels[state])
	}

	async runMacroAction(state, id) {
		const labels = { on: 'On', off: 'Off', cancel: 'Cancel' }
		if (!labels[state]) return false
		await this.press('macros', id, labels[state], { on: 1, off: 0 }[state])
		const status = await this.getControlStatus()
		return { state: status.macros[id] }
	}

	async runOverridesAction(state, id) {
		const labels = { activate: 'Enable', deactivate: 'Disable' }
		if (!labels[state]) return false
		return this.press('overrides', id, labels[state], state === 'activate')
	}

	async runSequencesAction(state, id) {
		const labels = { start: 'Start', stop: 'Stop', pause: 'Pause', resume: 'Resume' }
		if (!labels[state]) return false
		return this.press('sequences', id, labels[state])
	}

	async runWallAction(state, id) {
		if (state !== 'toggle') return false
		return this.press('walls', id, (row) => (row.state === 1 ? 'Close' : 'Open'))
	}

	async runChannelsAction() {
		throw new Error('Channel levels are not available from the web interface of Paradigm firmware 4 and later')
	}

	// ---- Reading and pressing ----

	/** Read every list again. */
	async refresh() {
		await this.withSession(async () => {
			const rows = []
			for (const node of this.session.nodes) rows.push(...(await this.openNode(node)))
			if (!rows.length) throw new SessionError('The processor did not send any presets, macros or overrides')
			this.objects = assignIds(rows)
		})
	}

	/**
	 * Press the button with this label on the row of an object.
	 *
	 * The list is always opened immediately beforehand, and the object is looked up in it
	 * by name, so a press can never reach a different object than the one asked for.
	 *
	 * @param alreadyState state in which there is nothing to do. The web interface shows a
	 *   macro or override only the button for the opposite of its current state.
	 */
	async press(feature, id, label, alreadyState) {
		await this.exclusive(async () => {
			if (!this.objects) await this.refresh()

			const known = this.objects.find((each) => each.feature === feature && each.id === String(id))
			if (!known) throw new Error(`"${id}" was not found in the ${feature} on the processor`)

			const findRow = (rows) =>
				rows.find((each) => each.feature === feature && each.name === known.name && each.index === known.index)
			const open = () => {
				const node = this.session.nodes.find((each) => each.name === known.space)
				if (!node) throw new Error(`"${known.space}" was not found on the processor`)
				return this.openNode(node)
			}

			// Opening the list is safe to repeat after a reconnect. Pressing is not, so it is
			// kept out of withSession: a press is sent once, or fails with an error.
			const row = findRow(await this.withSession(open))
			if (!row) throw new Error(`"${known.name}" was not found in the ${feature} on the processor`)
			if (alreadyState !== undefined && row.state === alreadyState) return

			const wanted = typeof label === 'function' ? label(row) : label
			const signal = row.buttons[wanted]
			if (!signal) {
				const available = Object.keys(row.buttons).join(', ') || 'none'
				throw new Error(`"${known.name}" has no "${wanted}" button at the moment (available: ${available})`)
			}

			const reply = await this.send(`signal=${signal}&type=click&button=1`)
			if (/Wt-dialog/.test(reply)) {
				// Unknown question, so do not answer it. Start again with a clean session.
				this.session = undefined
				throw new Error(`The processor asked for confirmation of "${wanted}" on "${known.name}", so it was not done`)
			}
		})

		// Not part of the exclusive task, so that the next press does not have to wait for it
		await new Promise((resolve) => setTimeout(resolve, this.settleTime))
		return true
	}

	/** Open an item of the tree, and return the rows of the lists it shows. */
	async openNode(node) {
		// Opening the item that is already open sends nothing back, so leave it first
		if (this.session.open === node.id) await this.clickNode(this.session.root)

		const reply = await this.clickNode(node.id)
		return parseLists(reply).map((row) => ({ ...row, space: node.name }))
	}

	async clickNode(nodeId) {
		const event = (prefix, type, domType) =>
			[
				'signal=user',
				`id=${this.session.tree}`,
				'name=itemEvent',
				'an=4',
				`a0=${encodeURIComponent(`${nodeId}:1`)}`,
				`a1=${type}`,
				'a2=',
				'a3=',
				`type=${domType}`,
				'button=1',
			]
				.map((each) => prefix + each)
				.join('&')

		const reply = await this.send(`${event('', 'mousedown', 'mousedown')}&${event('e1', 'clicked', 'click')}`)
		this.session.open = nodeId
		return reply
	}

	async openSession() {
		const { script, ...session } = await this.loadPage('/control')

		const tree = script.match(/<div id="(\w+)"[^>]*class="[^"]*\bWt-treeview\b/)?.[1]
		const [project, ...nodes] = parseTree(script)
		if (!tree || !project || !session.ackId) {
			throw new Error('The control page of the Paradigm web interface is not available. It may require a login')
		}

		this.session = {
			...session,
			tree,
			nodes,
			root: project.id,
			open: project.id,
			project: project.name,
			time: script.match(/>(\d{1,2}:\d{2}\s*[ap]m[^<]*)</i)?.[1] ?? '',
		}
		await this.send('signal=load')
	}
}

class SessionError extends Error {}

// ---- Parsing ----

function lastAckId(script) {
	return [...script.matchAll(/_p_\.response\((\d+)/g)].pop()?.[1]
}

/** Items of the tree on the left. The first one is the project itself. */
function parseTree(script) {
	return [...script.matchAll(/<li id="(\w+)"(.*?)<span[^>]*data-object-name="t"[^>]*>([^<]*)<\/span>/gs)].map((match) => ({
		id: match[1],
		name: decode(match[3]),
	}))
}

/** Rows of every known list in a reply. */
function parseLists(reply) {
	const rows = []
	for (const [, title, body] of reply.matchAll(/<legend[^>]*>(.*?)<\/legend>(.*?)<\/fieldset>/gs)) {
		const feature = LISTS[text(title)]
		if (!feature) continue

		const seen = {}
		for (const [, row] of body.matchAll(/<tr[^>]*>(.*?)<\/tr>/gs)) {
			const cells = [...row.matchAll(/<td[^>]*>(.*?)<\/td>/gs)].map((match) => match[1])
			// Headings use <th>, and an empty list is a single "N/A" cell
			if (cells.length < 2) continue

			const name = text(cells[0])
			const buttons = {}
			for (const [, attributes, label] of row.matchAll(/<button([^>]*(?:"[^"]*"[^>]*)*)>(.*?)<\/button>/gs)) {
				const signal = attributes.match(/_p_\.update\(o,\\?'(s\w+)\\?'/)?.[1]
				if (signal && !/class="[^"]*Wt-disabled/.test(attributes)) buttons[text(label)] = signal
			}

			// Tells objects with the same name in the same list apart
			const index = seen[name] ?? 0
			seen[name] = index + 1
			rows.push({ feature, name, index, state: toState(feature, text(cells[1])), buttons })
		}
	}
	return rows
}

/** Convert a state from the web interface to the value the JSON endpoints used. */
function toState(feature, label) {
	if (feature === 'overrides') return /^(enabled|activated|on)$/i.test(label)
	if (feature === 'walls') return /^open/i.test(label) ? 1 : 0
	if (feature === 'macros') {
		if (/^on$/i.test(label)) return 1
		if (/^off$/i.test(label)) return 0
		if (/running/i.test(label)) return /off/i.test(label) ? 3 : 2
	}
	return label
}

/**
 * The web interface has no object numbers, so IDs are made from the names. They are used in
 * variable names. The space is only included when two spaces have an object with the same name.
 */
function assignIds(rows) {
	const count = {}
	const key = (row) => `${row.feature}/${slug(row.name)}`
	for (const row of rows) count[key(row)] = (count[key(row)] ?? 0) + 1

	const used = new Set()
	return rows.map((row) => {
		const base = count[key(row)] > 1 ? slug(`${row.space}_${row.name}`) : slug(row.name)
		let id = base
		for (let n = 2; used.has(`${row.feature}/${id}`); n++) id = `${base}_${n}`
		used.add(`${row.feature}/${id}`)
		return { ...row, id }
	})
}

function slug(name) {
	return (
		name
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '_')
			.replace(/^_+|_+$/g, '') || 'unnamed'
	)
}

function text(html) {
	return decode(html.replace(/<[^>]*>/g, ' '))
}

function decode(value) {
	const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }
	return value
		.replace(/\\(['"\\\/])/g, '$1') // the HTML is inside a JavaScript string
		.replace(/\\[nrt]/g, ' ')
		.replace(/&(?:#(\d+)|#x([0-9a-f]+)|(\w+));/gi, (match, dec, hex, name) => {
			if (dec) return String.fromCodePoint(Number(dec))
			if (hex) return String.fromCodePoint(parseInt(hex, 16))
			return named[name.toLowerCase()] ?? match
		})
		.replace(/\s+/g, ' ')
		.trim()
}

module.exports = Paradigm
module.exports.parseTree = parseTree
module.exports.parseLists = parseLists
module.exports.assignIds = assignIds
module.exports.WebClient = WebClient
module.exports.SessionError = SessionError
module.exports.text = text
