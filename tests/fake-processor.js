/**
 * A stand-in for a Paradigm processor with firmware 6: just enough of its web interface
 * to open a session, move through the tree, and press buttons. The HTML has the same
 * structure as the pages of a real P-ACP running 6.0.1.
 */
const http = require('node:http')

const BUTTONS = {
	Preset: { Activate: 'Activated', Deactivate: 'Deactivated', Record: undefined },
	Macro: { On: 'On', Off: 'Off' },
	Override: { Enable: 'Enabled', Disable: 'Disabled' },
}

class FakeProcessor {
	constructor() {
		this.tree = {
			Auditorium: { Preset: { 'House Full': 'Deactivated', 'Night & Day': 'Activated', "Director's": 'Altered' }, Sequence: {} },
			Lobby: { Preset: { 'House Full': 'Deactivated' }, Sequence: {} },
			Macros: { Macro: { 'Record Lockout': 'On', PANIC: 'Off' } },
			Overrides: { Override: { 'Work Lights on/off': 'Disabled', PANIC: 'Enabled' } },
		}
		// Universe View: { universe: { address: [level, source] } }
		this.levels = { 1: {}, 2: {}, 101: {} }
		this.sessions = new Map()
		this.pressed = []
		this.requests = []
		this.sessionCount = 0
		this.ids = 0
	}

	async start() {
		this.server = http.createServer((req, res) => {
			let body = ''
			req.on('data', (chunk) => (body += chunk))
			req.on('end', () => {
				if (this.failing) {
					res.statusCode = 500
					return res.end()
				}
				res.end(this.answer(new URL(req.url, 'http://test'), new URLSearchParams(body), req.method))
			})
		})
		await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve))
		this.host = `127.0.0.1:${this.server.address().port}`
	}

	async stop() {
		this.server.closeAllConnections()
		await new Promise((resolve) => this.server.close(resolve))
	}

	expireSessions() {
		this.sessions.clear()
	}

	answer(url, form, method) {
		const wtd = url.searchParams.get('wtd')
		if (method === 'GET' && !wtd) {
			const id = `Session${++this.sessionCount}`
			this.sessions.set(id, { signals: {}, ack: 100 })
			return `<!DOCTYPE html><script>var w='?wtd=${id}'+"&sid="+12345;</script>`
		}

		const session = this.sessions.get(wtd)
		if (!session) return 'if (window.Wt) window.Wt._p_.quit(null); window.location.reload(true);'
		if (url.searchParams.get('request') === 'script') {
			if (url.searchParams.get('_') === '/status') return this.statusPage(session)
			return this.page(session, url.searchParams.get('sid'))
		}

		this.requests.push(form)
		if (form.get('ackId') !== String(session.ack) || form.get('pageId') !== '1') throw new Error('Wrong ackId or pageId')
		return this.event(session, form)
	}

	page(session, sid) {
		if (sid !== '12345') throw new Error('Wrong sid')
		session.nodes = {}
		const item = (name) => {
			const id = `o${++this.ids}`
			session.nodes[id] = name
			return `<li id="${id}" class="Wt-trunk"><div id="${id}a" class="Wt-item"><div class="Wt-ctrl rh expand"></div><div data-object-name="o"><img alt="" data-object-name="i" src="/icons/x.png" /><span id="${id}b" data-object-name="t">${name}</span></div></div>`
		}
		session.selected = 'My School'
		if (this.loginRequired) return 'Wt._p_.response(1);<div>Please log in</div>'
		return `/* library code */ function x(){Wt._p_.response(1)}
			Wt4_4_0.setHtml(a,'<span>01:01pm UTC-05:00</span><div id="tree1" class="Wt-itemview Wt-treeview unselectable"><ul>${item('My School')}<ul>${Object.keys(this.tree)
				.map((name) => `${item(name)}</li>`)
				.join('')}</ul></li></ul></div>');
			Wt._p_.response(${session.ack});`
	}

	event(session, form) {
		const signal = form.get('signal')
		if (session.shown) return this.statusEvent(session, form)
		if (signal === 'load') return '{}'

		if (signal === 'user') {
			if (form.get('id') !== 'tree1' || form.get('a1') !== 'mousedown') throw new Error('Unexpected event')
			const name = session.nodes[form.get('a0').replace(':1', '')]
			if (!name) throw new Error('Unknown tree item')
			if (name === session.selected) return this.reply(session, '')
			session.selected = name
			return this.reply(session, this.panel(session, this.tree[name] ?? {}))
		}

		const press = session.signals[signal]
		if (!press) throw new Error('Unknown signal')
		this.pressed.push(`${press.type} ${press.name}: ${press.label}`)
		if (this.confirms) return this.reply(session, '<div class="Wt-dialog">Are you sure?</div>')
		const state = BUTTONS[press.type][press.label]
		if (state) press.list[press.name] = state
		return this.reply(session, '')
	}

	/** Levels are 0 in the page itself, and are sent once the Universe View is open. */
	statusPage(session) {
		if (this.loginRequired) return 'Wt._p_.response(1);<div>Please log in</div>'
		session.shown = Array.from({ length: 512 }, () => ['0', 'white'])
		session.universe = Object.keys(this.levels)[0]
		const cell = (each, i) =>
			`<td id="t${i}"><div id="c${i}" onclick="var e=event||window.event,o=this;if($(o).hasClass(\\'Wt-disabled\\')){return;}Wt._p_.update(o,\\'s9${i}\\',e,true);" class="cell value-cell" style="height:100.0%;"><span id="d${i}" class="text"><span id="v${i}" style="white-space:nowrap;">0</span></span></div></td>`
		const options = Object.keys(this.levels).map((each, i) => `<option value="${i}">sACN Universe ${each} (Input/Output)</option>`)
		return `setHtml(a,'<select id="sel" name="sel" onchange="var e=event||window.event,o=this;Wt._p_.update(o,\\'s1\\',e,true);">${options.join('')}</select><table>${session.shown.map(cell).join('')}</table>');Wt._p_.response(${session.ack});`
	}

	statusEvent(session, form) {
		const signal = form.get('signal')
		if (signal === 'load') {
			const item = (name, id) => `<a onclick="Wt._p_.update(o,\\'${id}\\',e,true);"><span>${name}</span></a>`
			return this.reply(session, item('Log', 's2') + item('Universe View', 's3') + item('Help', 's4'))
		}
		if (signal === 's3') session.viewing = true
		else if (signal === 's1') session.universe = Object.keys(this.levels)[Number(form.get('sel'))]
		else throw new Error('Unknown signal')
		if (!session.viewing) return this.reply(session, '')

		let script = `var j1=Wt4_4_0.$('title');Wt4_4_0.setHtml(j1,'sACN Universe ${session.universe}',false);`
		session.shown = session.shown.map(([level, colour], i) => {
			const [newLevel, source] = this.levels[session.universe][i + 1] ?? [0, 'none']
			const newColour = { paradigm: '#8CADCC', console: '#CC8C8C', none: 'rgb(248,248,255)' }[source]
			if (colour !== newColour) script += `var j1${i}=Wt4_4_0.$('c${i}');\nj1${i}.className='cell value-cell';\nj1${i}.style.backgroundColor='${newColour}';`
			if (level !== String(newLevel)) script += `var j2${i}=Wt4_4_0.$('v${i}');\nWt4_4_0.setHtml(j2${i},'${newLevel}',false);`
			return [String(newLevel), newColour]
		})
		return `Wt._p_.response(${++session.ack});{${script}}`
	}

	reply(session, html) {
		return `Wt._p_.response(${++session.ack});Wt4_4_0.setHtml(j1,'${html}');`
	}

	panel(session, lists) {
		const cell = (html) => `<td id="o${++this.ids}" style="padding:5.0px;">${html}</td>`
		const label = (text) => cell(`<span><span style="white-space:nowrap;">${text.replace(/&/g, '&amp;').replace(/'/g, "\\'")}</span></span>`)
		return Object.entries(lists)
			.map(([type, list]) => {
				const rows = Object.entries(list).map(([name, state]) => {
					const labels = Object.keys(BUTTONS[type]).filter((each) => type === 'Preset' || BUTTONS[type][each] !== state)
					const buttons = labels.map((each) => {
						const signal = `s${(++this.ids).toString(16)}`
						session.signals[signal] = { type, list, name, label: each }
						return cell(
							`<button id="o${this.ids}b" type="button" onclick="var e=event||window.event,o=this;if($(o).hasClass(\\'Wt-disabled\\')){Wt4_4_0.cancelEvent(e);return;}Wt._p_.update(o,\\'${signal}\\',e,true);" class="Wt-btn with-label">${each}</button>`,
						)
					})
					return `<tr id="r">${label(name)}${label(state)}${buttons.join('')}</tr>`
				})
				return `<fieldset style="x"><legend id="l">${type} List</legend><table><thead><tr><th>Name</th><th>State</th></tr></thead><tbody>${rows.join('') || `<tr id="r">${label('N/A')}</tr>`}</tbody></table></fieldset>`
			})
			.join('')
	}
}

module.exports = FakeProcessor
