import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import { _, format, intlLocale } from '../../i18n.js';
import { warn } from '../../logger.js';
import { createSession, fetchJson } from '../../net.js';
import { DATA_URL, PROVIDERS, SCHEDULE_FALLBACKS, SLOTS_PER_DAY, groupLabel, kyivNow, midnightUnix, missingDays, scheduleStatus } from '../../outages.js';
import { ADAPTERS, matchAddress } from '../../planned.js';

export const type = 'power';
export const label = 'Power Outages';
export const stylesheet = 'widgets/power/stylesheet.css';
export const defaultSize = 'small';
export const optional = true;

const FETCH_SECONDS = 10 * 60;
// After a failed fetch (no network right after resume, say) instead of a full FETCH_SECONDS.
const RETRY_SECONDS = 30;
const RENDER_SECONDS = 60;
const SLOT_COLORS = {
	on: '#33d17a',
	off: '#e01b24',
	maybe: '#f6d32d',
	unknown: null,
	// Address outages announced by the oblenergo, on top of the queue schedule.
	planned: '#c061cb',
	emergency: '#ff7800',
};
// Planned works change rarely and their page is heavy; emergencies follow FETCH_SECONDS.
const PLANNED_FETCH_MS = 30 * 60 * 1000;

const state = {
	session: null,
	cancellable: null,
	fetchId: 0,
	renderId: 0,
	retryId: 0,
	fetching: false,
	provider: null,
	data: null,
	error: false,
	settings: null,
	// Address outages: raw events per kind for eventsArea ('provider|area').
	eventsArea: null,
	events: {planned: null, emergency: null},
	plannedAt: 0,
};
const liveBodies = new Map();
const listeners = new Set();
// Tomorrow's schedule is a second page once it is published (usually the
// evening before). Page and page count by widget id, kept across rerenders.
const pages = new Map();
const pageCounts = new Map();
// Touchpads send a burst of smooth-scroll events per swipe.
const FLIP_COOLDOWN_MS = 400;
let lastFlip = 0;

// How long before an outage the top bar item appears, and turns yellow.
const PANEL_AHEAD_MINUTES = 120;
const PANEL_SOON_MINUTES = 30;

// Cards at least this wide (medium, large) list the day's outages on the right.
const WIDE_MIN_WIDTH = 400;
const LIST_MAX_ROWS = 6;

function formatTime(date) {
	return date.toLocaleTimeString(intlLocale(), {hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Kyiv'});
};

function providerName(provider) {
	const entry = PROVIDERS.find(([id]) => id === provider);

	return entry ? _(entry[1]) : provider;
};

function isCancelled(error) {
	return error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED);
};

// Today or tomorrow missing upstream comes from the oblenergo's own site.
async function fillMissingDays(provider, data) {
	const fallback = SCHEDULE_FALLBACKS[provider];
	const wanted = missingDays(data);

	if (!fallback || Object.keys(wanted).length === 0) {
		return;
	};

	try {
		const days = await fallback.fetchDays(state.session, wanted, state.cancellable);

		data.fact ??= {};
		data.fact.data ??= {};
		Object.assign(data.fact.data, days);
	} catch (error) {
		if (isCancelled(error)) {
			throw error;
		};

		warn('outages-fallback', `Could not fetch outage schedule from ${fallback.source}: ${error.message}`);
	};
};

async function fetchSchedule(provider) {
	try {
		const data = await fetchJson(state.session, format(DATA_URL, provider), state.cancellable);

		await fillMissingDays(provider, data);
		state.provider = provider;
		state.data = data;
		state.error = false;
	} catch (error) {
		if (!isCancelled(error)) {
			warn('outages-fetch', `Could not fetch outage schedule: ${error.message}`);
			state.error = true;
		};
	};
};

function eventKey(event) {
	return [event.kind, event.start.getTime(), event.end.getTime(), event.city, ...event.streets.map(street => street.name)].join('|');
};

// Sites drop the day's list in the evening, outages still running included
// (hoe.com.ua switches to tomorrow). An outage that has started stays until
// its announced end; one that vanished before starting counts as cancelled.
function keepStarted(previous, fresh) {
	const now = Date.now();
	const known = new Set(fresh.map(eventKey));
	const running = (previous ?? []).filter(event =>
		event.start <= now && event.end > now && !known.has(eventKey(event)));

	return [...fresh, ...running];
};

async function fetchEvents(provider) {
	const adapter = ADAPTERS[provider];
	const area = state.settings?.get_string('outage-area') ?? '';
	const areaKey = `${provider}|${area}`;

	if (!adapter || !area) {
		return;
	};

	if (state.eventsArea !== areaKey) {
		state.eventsArea = areaKey;
		state.events = {planned: null, emergency: null};
		state.plannedAt = 0;
	};

	const kinds = Date.now() - state.plannedAt >= PLANNED_FETCH_MS ? ['emergency', 'planned'] : ['emergency'];

	await Promise.all(kinds.map(async kind => {
		try {
			const fresh = await adapter.fetch(state.session, area, kind, state.cancellable);

			state.events[kind] = keepStarted(state.events[kind], fresh);

			if (kind === 'planned') {
				state.plannedAt = Date.now();
			};
		} catch (error) {
			if (!isCancelled(error)) {
				warn(`outages-${kind}`, `Could not fetch ${kind} outages from ${adapter.source}: ${error.message}`);
			};
		};
	}));
};

async function fetchData() {
	const provider = state.settings?.get_string('outage-provider') ?? '';

	if (!provider || state.fetching) {
		return;
	};

	state.fetching = true;
	try {
		await Promise.all([fetchSchedule(provider), fetchEvents(provider)]);
	} finally {
		state.fetching = false;
	};

	// Stale data from before midnight would show "No schedule today" until the next full cycle.
	if (state.error && state.fetchId && !state.retryId) {
		state.retryId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, RETRY_SECONDS, () => {
			state.retryId = 0;
			fetchData();
			return GLib.SOURCE_REMOVE;
		});
	};

	rerender();
};

// Address outages that are on or ahead, sorted by start. Empty until the
// area and the address are set.
function addressEvents(settings) {
	const get = key => settings?.get_string(key) ?? '';
	const areaKey = `${get('outage-provider')}|${get('outage-area')}`;

	if (state.eventsArea !== areaKey) {
		return [];
	};

	const now = Date.now();
	const events = [...(state.events.planned ?? []), ...(state.events.emergency ?? [])];

	return matchAddress(events, {city: get('outage-city'), street: get('outage-street'), house: get('outage-house')})
		.filter(event => event.end > now);
};

function splitEvents(events) {
	const now = Date.now();

	return {
		active: events.find(event => event.start <= now) ?? null,
		upcoming: events.find(event => event.start > now) ?? null,
	};
};

function formatDay(date) {
	return date.toLocaleDateString(intlLocale(), {day: '2-digit', month: '2-digit', timeZone: 'Europe/Kyiv'});
};

function kindLabel(event) {
	return event.kind === 'planned' ? _('Planned') : _('Emergency');
};

// "Планове · 11:20–20:20", with dates when not today.
function eventLabel(event) {
	const today = formatDay(new Date());
	const startDay = formatDay(event.start);
	const endDay = formatDay(event.end);
	const start = `${startDay === today ? '' : `${startDay} `}${formatTime(event.start)}`;
	const end = event.endKnown ? `${endDay === startDay ? '' : `${endDay} `}${formatTime(event.end)}` : '?';

	return `${kindLabel(event)} · ${start}–${end}`;
};

// Paints address outages over the queue slots of one day. Queue outages
// stay on top, so the strip still shows when the queue is off.
function withEvents(slots, events, dayUnix) {
	const result = slots ? [...slots] : new Array(SLOTS_PER_DAY).fill('unknown');

	for (const event of events) {
		for (let slot = 0; slot < SLOTS_PER_DAY; slot++) {
			const from = (dayUnix + slot * 30 * 60) * 1000;

			if (result[slot] !== 'off' && event.start.getTime() < from + 30 * 60 * 1000 && event.end.getTime() > from) {
				result[slot] = event.kind;
			};
		};
	};

	return result;
};

function start(settings) {
	state.settings = settings;

	if (state.fetchId) {
		return;
	};

	state.session = createSession();
	state.cancellable = new Gio.Cancellable();
	state.fetchId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, FETCH_SECONDS, () => {
		fetchData();
		return GLib.SOURCE_CONTINUE;
	});
	// The schedule moves with the clock even without new data.
	state.renderId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, RENDER_SECONDS, () => {
		if (liveBodies.size === 0 && listeners.size === 0) {
			stop();
			return GLib.SOURCE_REMOVE;
		};

		rerender();
		return GLib.SOURCE_CONTINUE;
	});
	fetchData();
};

function stop() {
	for (const key of ['fetchId', 'renderId', 'retryId']) {
		if (state[key]) {
			GLib.source_remove(state[key]);
			state[key] = 0;
		};
	};

	state.cancellable?.cancel();
	state.cancellable = null;
	state.session?.abort();
	state.session = null;
	state.fetching = false;
};

export function cleanup() {
	stop();
	liveBodies.clear();
	listeners.clear();
	state.settings = null;
};

function rerender() {
	for (const [body, context] of liveBodies) {
		body.destroy_all_children();
		build(body, context);
	};

	const summary = panelSummary();

	for (const listener of listeners) {
		listener(summary);
	};
};

function slotClock(slot) {
	return `${String(Math.floor(slot / 2)).padStart(2, '0')}:${slot % 2 ? '30' : '00'}`;
};

// "08:00–12:00, 16:00–18:00?" where the question mark is a possible outage.
function outageRanges(slots) {
	const ranges = [];
	let start = null;

	for (let slot = 0; slot <= slots.length; slot++) {
		if (start !== null && slots[slot] !== slots[start]) {
			ranges.push(`${slotClock(start)}–${slotClock(slot)}${slots[start] === 'maybe' ? '?' : ''}`);
			start = null;
		};

		if (start === null && ['off', 'maybe'].includes(slots[slot])) {
			start = slot;
		};
	};

	return ranges.join(', ') || _('none');
};

// null unless an outage is on or close. {text, color, lines}
function panelSummary() {
	const provider = state.settings?.get_string('outage-provider') ?? '';
	const group = state.settings?.get_string('outage-group') ?? '';
	const data = state.provider === provider ? state.data : null;
	const status = provider && group && data ? scheduleStatus(data, group) : null;
	const events = addressEvents(state.settings);
	const {active, upcoming} = splitEvents(events);

	if (!status?.today && events.length === 0) {
		return null;
	};

	const lines = events.slice(0, 3).map(eventLabel);

	if (status?.today) {
		// The queue status line would claim power during an address outage.
		if (!active) {
			lines.push(`${statusTitle(status.current)} · ${nextLabel(status)}`);
		};

		lines.push(
			`${_('Today')}: ${outageRanges(status.today)}`,
			`${_('Tomorrow')}: ${status.tomorrow ? outageRanges(status.tomorrow) : _('no schedule')}`,
		);
	};

	if (active) {
		return {
			text: active.endKnown ? format(_('until %s'), formatTime(active.end)) : kindLabel(active),
			color: SLOT_COLORS[active.kind],
			lines,
		};
	};

	const {current, next} = status ?? {};

	if (current === 'off' || current === 'maybe') {
		return {
			text: next ? format(_('until %s'), formatTime(next.at)) : statusTitle(current),
			color: SLOT_COLORS[current],
			lines,
		};
	};

	const minutes = current === 'on' && ['off', 'maybe'].includes(next?.state) ? (next.at - Date.now()) / 60000 : Infinity;
	const eventMinutes = upcoming ? (upcoming.start - Date.now()) / 60000 : Infinity;

	if (eventMinutes <= PANEL_AHEAD_MINUTES && eventMinutes <= minutes) {
		return {
			text: formatTime(upcoming.start),
			color: eventMinutes <= PANEL_SOON_MINUTES ? SLOT_COLORS.maybe : null,
			lines,
		};
	};

	if (minutes > PANEL_AHEAD_MINUTES) {
		return null;
	};

	return {
		text: `${next.state === 'maybe' ? '~' : ''}${formatTime(next.at)}`,
		color: next.state === 'off' && minutes <= PANEL_SOON_MINUTES ? SLOT_COLORS.maybe : null,
		lines,
	};
};

// Keeps fetching without a widget on the desktop. The listener gets the
// summary now and after every refresh. Returns the unsubscribe.
export function subscribe(settings, listener) {
	listeners.add(listener);
	state.settings = settings;
	listener(panelSummary());
	start(settings);

	return () => listeners.delete(listener);
};

export function refresh() {
	if (state.fetchId) {
		fetchData();
	};
};

export function style(theme) {
	return `background-color: ${theme.background}; border-color: ${theme.border}; color: ${theme.text};`;
};

function statusTitle(current) {
	switch (current) {
		case 'on':
			return _('Power on');
		case 'off':
			return _('Power off');
		case 'maybe':
			return _('Possible outage');
		default:
			return _('No data');
	};
};

function nextLabel(status) {
	if (!status.next) {
		return status.tomorrow ? _('No changes until tomorrow night') : _('No changes until midnight');
	};

	const time = formatTime(status.next.at);

	switch (status.next.state) {
		case 'off':
			return format(_('Outage at %s'), time);
		case 'maybe':
			return format(_('Possible outage at %s'), time);
		case 'on':
			return format(_('Power back at %s'), time);
		default:
			return format(_('Schedule ends at %s'), time);
	};
};

const HOURS_PER_DAY = 24;
const SCALE_HOURS = [0, 6, 12, 18, 24];

// Whole-pixel bar width, so every hour bar is exactly the same size. The gap
// is picked per width to leave the smallest remainder, which is then split
// evenly on both sides.
function stripGeometry(width) {
	let best = null;

	for (const gap of [2, 1, 3]) {
		const bar = Math.floor((width - gap * (HOURS_PER_DAY - 1)) / HOURS_PER_DAY);

		if (bar < 1) {
			continue;
		};

		const used = bar * HOURS_PER_DAY + gap * (HOURS_PER_DAY - 1);

		if (!best || width - used < best.rest) {
			best = {bar, gap, rest: width - used};
		};
	};

	best ??= {bar: 1, gap: 0, rest: Math.max(0, width - HOURS_PER_DAY)};
	best.offset = Math.floor(best.rest / 2);
	return best;
};

const HourStripLayout = GObject.registerClass(
	class HourStripLayout extends Clutter.LayoutManager {
		vfunc_get_preferred_width(_container, _forHeight) {
			return [HOURS_PER_DAY, HOURS_PER_DAY * 4];
		}

		vfunc_get_preferred_height(container, forWidth) {
			let [min, nat] = [0, 0];

			for (const child of container) {
				const [childMin, childNat] = child.get_preferred_height(-1);

				min = Math.max(min, childMin);
				nat = Math.max(nat, childNat);
			};

			return [min, nat];
		}

		vfunc_allocate(container, box) {
			const {bar, gap, offset} = stripGeometry(Math.floor(box.get_width()));
			const children = [...container];

			children.forEach((child, index) => {
				const childBox = new Clutter.ActorBox();
				const x = box.x1 + offset + index * (bar + gap);

				childBox.set_origin(x, box.y1);
				childBox.set_size(bar, box.get_height());
				child.allocate(childBox);
			});
		}
	});

// Places the hour labels under the matching gaps of the strip above.
const HourScaleLayout = GObject.registerClass(
	class HourScaleLayout extends HourStripLayout {
		vfunc_allocate(container, box) {
			const {bar, gap, offset} = stripGeometry(Math.floor(box.get_width()));
			const step = bar + gap;
			const end = offset + step * HOURS_PER_DAY - gap;

			[...container].forEach((child, index) => {
				const hour = SCALE_HOURS[index];
				const [, width] = child.get_preferred_width(-1);
				const [, height] = child.get_preferred_height(width);
				let x = offset + hour * step - gap / 2 - width / 2;

				if (hour === 0) {
					x = offset;
				} else if (hour === HOURS_PER_DAY) {
					x = end - width;
				};

				const childBox = new Clutter.ActorBox();

				childBox.set_origin(Math.round(box.x1 + x), box.y1);
				childBox.set_size(width, height);
				child.allocate(childBox);
			});
		}
	});

function buildStrip(slots, currentSlot, theme) {
	const strip = new St.Widget({
		style_class: 'widget-power-strip',
		layout_manager: new HourStripLayout(),
		x_expand: true,
	});
	const currentHour = Math.floor(currentSlot / 2);

	// Each hour bar holds two half-hour slots, so half-hour outages stay visible.
	for (let hour = 0; hour < SLOTS_PER_DAY / 2; hour++) {
		const current = hour === currentHour;
		const hourBar = new St.BoxLayout({
			style_class: current ? 'widget-power-hour widget-power-hour-current' : 'widget-power-hour',
			style: current ? `border-color: ${theme.text};` : '',
		});

		for (const [half, slot] of [['first', hour * 2], ['second', hour * 2 + 1]]) {
			hourBar.add_child(new St.Widget({
				style_class: `widget-power-slot widget-power-slot-${half}`,
				style: `background-color: ${SLOT_COLORS[slots[slot]] ?? theme.track};`,
				x_expand: true,
				y_expand: true,
			}));
		};

		strip.add_child(hourBar);
	};

	return strip;
};

// Places each label under the start or end of its slot: between two hour
// bars for a whole hour, mid-bar for a half hour. Kept inside the strip.
const OutageScaleLayout = GObject.registerClass(
	class OutageScaleLayout extends HourStripLayout {
		vfunc_allocate(container, box) {
			const {bar, gap, offset} = stripGeometry(Math.floor(box.get_width()));
			const step = bar + gap;
			const end = offset + step * HOURS_PER_DAY - gap;

			for (const child of container) {
				const hour = Math.floor(child._slot / 2);
				const [, width] = child.get_preferred_width(-1);
				const [, height] = child.get_preferred_height(width);
				const center = child._slot % 2 ? offset + hour * step + bar / 2 : offset + hour * step - gap / 2;
				const x = Math.min(Math.max(center - width / 2, offset), end - width);
				const childBox = new Clutter.ActorBox();

				childBox.set_origin(Math.round(box.x1 + x), box.y1);
				childBox.set_size(width, height);
				child.allocate(childBox);
			};
		}
	});

// Under the bars: the start and end of each outage, or the plain 0/6/12/18/24
// scale on a day without outages.
function buildScale(createLabel, theme, slots = null) {
	const marks = slots ? outageMarks(slots) : [];
	const scale = new St.Widget({
		style_class: 'widget-power-scale',
		layout_manager: marks.length > 0 ? new OutageScaleLayout() : new HourScaleLayout(),
		x_expand: true,
	});

	if (marks.length === 0) {
		for (const hour of SCALE_HOURS) {
			scale.add_child(createLabel(String(hour), 'widget-power-scale-label', `color: ${theme.muted};`));
		};

		return scale;
	};

	for (const {slot, text} of marks) {
		const label = createLabel(text, 'widget-power-scale-label', `color: ${theme.muted};`);

		label.x_expand = false;
		label._slot = slot;
		scale.add_child(label);
	};

	return scale;
};

// Start and end of each outage as scale labels: whole hours as "08", half
// hours as "12:30". Labels that would overlap are left out: starts go
// first, longer outages before shorter ones, and an end shows only next to
// its own start. [{slot, text}] by slot.
function outageMarks(slots) {
	const outages = slotRuns(slots)
		.filter(run => run.state !== 'on' && run.state !== 'unknown')
		.sort((a, b) => (b.to - b.from) - (a.to - a.from));
	const label = slot => slot % 2 ? slotClock(slot) : slotClock(slot).slice(0, 2);
	const clear = (a, b) => Math.abs(a.slot - b.slot) / SLOTS_PER_DAY >= (a.text.length > 2 || b.text.length > 2 ? 0.14 : 0.08);
	const marks = [];
	const shown = new Set();
	const place = mark => {
		if (marks.every(other => clear(mark, other))) {
			marks.push(mark);
			return true;
		};

		return false;
	};

	for (const run of outages) {
		if (place({slot: run.from, text: label(run.from)})) {
			shown.add(run);
		};
	};

	for (const run of outages) {
		if (shown.has(run)) {
			place({slot: run.to, text: label(run.to)});
		};
	};

	return marks.sort((a, b) => a.slot - b.slot);
};

// Runs of equal slots: [{state, from, to}], `to` exclusive.
function slotRuns(slots) {
	const runs = [];

	slots.forEach((slotState, slot) => {
		const last = runs.at(-1);

		if (last?.state === slotState) {
			last.to = slot + 1;
		} else {
			runs.push({state: slotState, from: slot, to: slot + 1});
		};
	});

	return runs;
};

function duration(minutes) {
	const hours = Math.floor(minutes / 60);
	const rest = minutes % 60;

	if (hours && rest) {
		return format(_('%s h %s min'), hours, rest);
	};

	return hours ? format(_('%s h'), hours) : format(_('%s min'), rest);
};

function hexToRgb(hex) {
	const value = parseInt(String(hex).replace('#', ''), 16);

	return Number.isFinite(value)
		? [(value >> 16 & 255) / 255, (value >> 8 & 255) / 255, (value & 255) / 255]
		: [1, 1, 1];
};

// Children with `_at` (0–1) are centered on that point and kept inside the
// box; children with `_from`/`_to` span that part of the width, `_inset`
// pixels shorter at the top and at the bottom.
const FractionLayout = GObject.registerClass(
	class FractionLayout extends Clutter.LayoutManager {
		vfunc_get_preferred_width(_container, _forHeight) {
			return [0, 0];
		}

		vfunc_get_preferred_height(container, _forWidth) {
			let natural = 0;

			for (const child of container) {
				natural = Math.max(natural, child.get_preferred_height(-1)[1]);
			};

			return [natural, natural];
		}

		vfunc_allocate(container, box) {
			const width = box.get_width();
			const height = box.get_height();

			for (const child of container) {
				const childBox = new Clutter.ActorBox();

				if (child._at !== undefined) {
					const [, childWidth] = child.get_preferred_width(-1);
					const [, childHeight] = child.get_preferred_height(childWidth);
					const x = Math.min(Math.max(child._at * width - childWidth / 2, 0), width - childWidth);

					childBox.set_origin(Math.round(box.x1 + x), box.y1);
					childBox.set_size(childWidth, Math.min(childHeight, height));
				} else {
					const inset = child._inset ?? 0;
					const x1 = Math.round(child._from * width);
					const x2 = Math.round(child._to * width);

					childBox.set_origin(box.x1 + x1, box.y1 + inset);
					childBox.set_size(Math.max(0, x2 - x1), Math.max(0, height - inset * 2));
				};

				child.allocate(childBox);
			};
		}
	});

// Downward triangle over the current time on the line strip.
const Caret = GObject.registerClass(
	class Caret extends St.DrawingArea {
		_init(color) {
			super._init({style_class: 'widget-power-caret'});
			this._color = hexToRgb(color);
		};

		vfunc_repaint() {
			const cr = this.get_context();
			const [width, height] = this.get_surface_size();

			cr.moveTo(0, 0);
			cr.lineTo(width, 0);
			cr.lineTo(width / 2, height);
			cr.closePath();
			cr.setSourceRGBA(...this._color, 1);
			cr.fill();
			cr.$dispose();
		};
	});

// The day as one bar: outages are cut into it as pills, a caret marks the
// current time (`now`, 0–1, or null) and the labels sit at the real start
// and end of each outage instead of a fixed 0/6/12/18 scale.
function buildLine(slots, now, theme, createLabel) {
	const line = new St.BoxLayout({
		style_class: 'widget-power-line',
		orientation: Clutter.Orientation.VERTICAL,
		x_expand: true,
	});
	const row = styleClass => new St.Widget({style_class: styleClass, layout_manager: new FractionLayout(), x_expand: true});
	const caretRow = row('widget-power-line-caret-row');
	const track = row('widget-power-line-track');
	const labels = row('widget-power-line-labels');
	const hasPower = slots.includes('on');
	const base = new St.Widget({
		style_class: 'widget-power-line-base',
		style: `background-color: ${hasPower ? SLOT_COLORS.on : theme.track};`,
	});

	base._from = 0;
	base._to = 1;
	track.add_child(base);

	for (const run of slotRuns(slots)) {
		if (run.state === 'on' || (run.state === 'unknown' && !hasPower)) {
			continue;
		};

		const pill = new St.Widget({
			style_class: 'widget-power-line-cut',
			style: `background-color: ${SLOT_COLORS[run.state] ?? theme.track};`,
		});

		pill._from = run.from / SLOTS_PER_DAY;
		pill._to = run.to / SLOTS_PER_DAY;
		pill._inset = 1;
		track.add_child(pill);
	};

	for (const {slot, text} of outageMarks(slots)) {
		const label = createLabel(text, 'widget-power-scale-label', `color: ${theme.muted};`);

		label.x_expand = false;
		label._at = slot / SLOTS_PER_DAY;
		labels.add_child(label);
	};

	if (now !== null) {
		const caret = new Caret(theme.text);

		caret._at = now;
		caretRow.add_child(caret);
	};

	line.add_child(caretRow);
	line.add_child(track);
	line.add_child(labels);
	return line;
};

function buildDayStrip(slots, nowMinute, theme, createLabel, stripStyle) {
	if (stripStyle === 'line') {
		return [buildLine(slots, nowMinute === null ? null : nowMinute / (24 * 60), theme, createLabel)];
	};

	return [buildStrip(slots, nowMinute === null ? -1 : Math.floor(nowMinute / 30), theme), buildScale(createLabel, theme, slots)];
};

// Medium and large cards: the day's outages as rows beside the main part.
// `nowMinute` is null for tomorrow.
function buildOutageList(container, title, slots, nowMinute, theme, createLabel) {
	container.add_child(createLabel(title, 'widget-power-list-title', `color: ${theme.text};`));

	if (!slots) {
		container.add_child(createLabel(_('No schedule'), 'widget-power-detail', `color: ${theme.muted};`));
		return;
	};

	const outages = slotRuns(slots).filter(run => !['on', 'unknown'].includes(run.state));
	const nowSlot = nowMinute === null ? -1 : Math.floor(nowMinute / 30);

	if (outages.length === 0) {
		container.add_child(createLabel(_('No outages'), 'widget-power-detail', `color: ${theme.muted};`));
		return;
	};

	const list = new St.BoxLayout({
		style_class: 'widget-power-list',
		orientation: Clutter.Orientation.VERTICAL,
		x_expand: true,
	});

	for (const run of outages.slice(0, LIST_MAX_ROWS)) {
		const past = nowSlot >= 0 && run.to <= nowSlot;
		const running = nowSlot >= 0 && run.from <= nowSlot && nowSlot < run.to;
		const row = new St.BoxLayout({
			style_class: 'widget-power-list-row',
			style: running ? `background-color: ${theme.track};` : '',
			opacity: past ? 110 : 255,
			x_expand: true,
		});
		const dot = new St.Widget({
			style_class: 'widget-power-list-dot',
			// A red dot would vanish on the red card.
			style: `background-color: ${run.state === 'off' && theme.danger ? theme.text : SLOT_COLORS[run.state] ?? theme.muted};`,
			y_align: Clutter.ActorAlign.CENTER,
		});
		const range = createLabel(`${slotClock(run.from)}–${slotClock(run.to)}${run.state === 'maybe' ? '?' : ''}`, 'widget-power-list-range', `color: ${theme.text};`);
		const note = createLabel(running
			? format(_('%s left'), duration(run.to * 30 - nowMinute))
			: duration((run.to - run.from) * 30), 'widget-power-list-note', `color: ${theme.muted};`);

		range.y_align = Clutter.ActorAlign.CENTER;
		note.y_align = Clutter.ActorAlign.CENTER;
		note.x_expand = false;
		row.add_child(dot);
		row.add_child(range);
		row.add_child(note);
		list.add_child(row);
	};

	container.add_child(list);

	if (outages.length > LIST_MAX_ROWS) {
		container.add_child(createLabel(format(_('+%s more'), outages.length - LIST_MAX_ROWS), 'widget-power-list-note', `color: ${theme.muted};`));
	};

	const offMinutes = outages
		.filter(run => run.state !== 'maybe')
		.reduce((sum, run) => sum + (run.to - run.from) * 30, 0);

	container.add_child(new St.Widget({y_expand: true}));
	container.add_child(createLabel(format(_('Without power: %s'), duration(offMinutes)), 'widget-power-list-total', `color: ${theme.muted};`));
};

function build(body, {createLabel, theme: baseTheme, settings, setDanger, widget, sizeForWidget}) {
	const provider = settings?.get_string('outage-provider') ?? '';
	const group = settings?.get_string('outage-group') ?? '';
	const stripStyle = settings?.get_string('power-strip-style') ?? 'bars';
	const header = new St.BoxLayout({style_class: 'widget-power-header'});
	const data = state.provider === provider ? state.data : null;
	const status = provider && group && data ? scheduleStatus(data, group) : null;
	const events = addressEvents(settings);
	const {active, upcoming} = splitEvents(events);
	// Red card only while the power is surely off: not for 'maybe', not ahead of time.
	const danger = Boolean(provider && group && data && (active || status?.current === 'off'));
	const theme = danger
		? {...baseTheme, text: '#ffffff', muted: 'rgba(255, 255, 255, 0.82)', track: 'rgba(255, 255, 255, 0.18)', danger: true}
		: baseTheme;
	const iconState = active?.kind ?? status?.current;
	const icon = new St.Icon({
		icon_name: 'ac-adapter-symbolic',
		style_class: 'widget-power-icon',
		style: `color: ${danger ? theme.text : iconState ? SLOT_COLORS[iconState] ?? theme.muted : theme.muted};`,
	});

	setDanger?.(danger);
	const title = provider && group
		? format(_('Group %s'), groupLabel(group))
		: _('Power Outages');
	const headerLabel = createLabel(title, 'widget-power-group', `color: ${theme.muted};`);

	headerLabel.y_align = Clutter.ActorAlign.CENTER;
	header.add_child(icon);
	header.add_child(headerLabel);

	// Wide cards keep the small layout on the left and list outages on the right.
	const wide = widget && sizeForWidget ? sizeForWidget(widget)[0] >= WIDE_MIN_WIDTH : false;
	let main = body;
	let side = null;

	if (wide) {
		const columns = new St.BoxLayout({style_class: 'widget-power-columns', x_expand: true, y_expand: true});

		// x_expand: false stops the labels' x_expand from widening the column.
		main = new St.BoxLayout({style_class: 'widget-power-main', orientation: Clutter.Orientation.VERTICAL, x_expand: false, y_expand: true});
		side = new St.BoxLayout({style_class: 'widget-power-side', orientation: Clutter.Orientation.VERTICAL, x_expand: true, y_expand: true});
		columns.add_child(main);
		columns.add_child(side);
		body.add_child(columns);
	};

	main.add_child(header);
	main.add_child(new St.Widget({y_expand: true}));

	pageCounts.set(widget?.id, 1);

	if (!provider || !group) {
		main.add_child(createLabel(_('Choose your group'), 'widget-power-title', `color: ${theme.text};`));
		main.add_child(createLabel(_('Open extension settings'), 'widget-power-detail', `color: ${theme.muted};`));
		return;
	};

	if (!data) {
		main.add_child(createLabel(state.error ? _('No data') : _('Loading…'), 'widget-power-title', `color: ${theme.text};`));
		main.add_child(createLabel(providerName(provider), 'widget-power-detail', `color: ${theme.muted};`));
		return;
	};

	const now = kyivNow();
	const nowMinute = now.get_hour() * 60 + now.get_minute();
	const todayUnix = midnightUnix(now);
	const todayEnd = (todayUnix + 24 * 3600) * 1000;
	const eventsToday = events.filter(event => event.start.getTime() < todayEnd);
	const pageCount = status.tomorrow ? 2 : 1;
	const page = Math.min(pages.get(widget?.id) ?? 0, pageCount - 1);

	pageCounts.set(widget?.id, pageCount);

	if (page === 1) {
		const tomorrowUnix = todayUnix + 24 * 3600;
		const tomorrow = withEvents(status.tomorrow, events, tomorrowUnix);

		main.add_child(createLabel(_('Tomorrow'), 'widget-power-title', `color: ${theme.text};`));
		main.add_child(createLabel(outageRanges(status.tomorrow), 'widget-power-detail', `color: ${theme.muted};`));
		for (const actor of buildDayStrip(tomorrow, null, theme, createLabel, stripStyle)) {
			main.add_child(actor);
		};
		main.add_child(buildPageDots(page, pageCount, theme));

		if (side) {
			buildOutageList(side, _('Tomorrow'), tomorrow, null, theme, createLabel);
		};
		return;
	};

	if (active) {
		main.add_child(createLabel(statusTitle('off'), 'widget-power-title', `color: ${theme.text};`));
		main.add_child(createLabel(active.endKnown
			? format(_('%s until %s'), kindLabel(active), formatTime(active.end))
			: kindLabel(active), 'widget-power-detail', `color: ${theme.muted};`));
	} else if (status.today) {
		main.add_child(createLabel(statusTitle(status.current), 'widget-power-title', `color: ${theme.text};`));
		main.add_child(createLabel(nextLabel(status), 'widget-power-detail', `color: ${theme.muted};`));
	} else {
		main.add_child(createLabel(_('No schedule today'), 'widget-power-title', `color: ${theme.text};`));
		if (status.updated) {
			main.add_child(createLabel(format(_('Last schedule: %s'), status.updated), 'widget-power-detail', `color: ${theme.muted};`));
		};
	};

	if (upcoming) {
		main.add_child(createLabel(eventLabel(upcoming), 'widget-power-detail', `color: ${SLOT_COLORS[upcoming.kind]};`));
	};

	const today = status.today || eventsToday.length > 0 ? withEvents(status.today, eventsToday, todayUnix) : null;

	if (today) {
		for (const actor of buildDayStrip(today, nowMinute, theme, createLabel, stripStyle)) {
			main.add_child(actor);
		};
	};

	if (pageCount > 1) {
		main.add_child(buildPageDots(page, pageCount, theme));
	};

	if (side) {
		buildOutageList(side, _('Today'), today, nowMinute, theme, createLabel);
	};
};

function buildPageDots(page, pageCount, theme) {
	const dots = new St.BoxLayout({
		style_class: 'widget-power-pages',
		x_align: Clutter.ActorAlign.CENTER,
	});

	for (let index = 0; index < pageCount; index++) {
		dots.add_child(new St.Widget({
			style_class: 'widget-power-page-dot',
			style: `background-color: ${index === page ? theme.text : theme.muted};`,
			opacity: index === page ? 255 : 110,
		}));
	};

	return dots;
};

function scrollStep(event) {
	switch (event.get_scroll_direction()) {
		case Clutter.ScrollDirection.UP:
		case Clutter.ScrollDirection.LEFT:
			return -1;
		case Clutter.ScrollDirection.DOWN:
		case Clutter.ScrollDirection.RIGHT:
			return 1;
		case Clutter.ScrollDirection.SMOOTH: {
			const [dx, dy] = event.get_scroll_delta();
			const delta = Math.abs(dx) > Math.abs(dy) ? dx : dy;

			return Math.abs(delta) < 0.5 ? 0 : Math.sign(delta);
		};
		default:
			return 0;
	};
};

// Scrolling over the card flips between today and tomorrow. The body
// outlives rerenders, so the handler is connected once per body.
function connectPager(body) {
	body.reactive = true;
	body.connect('scroll-event', (_actor, event) => {
		const id = liveBodies.get(body)?.widget?.id;
		const pageCount = pageCounts.get(id) ?? 1;

		if (pageCount < 2) {
			return Clutter.EVENT_PROPAGATE;
		};

		const step = scrollStep(event);

		if (step === 0 || Date.now() - lastFlip < FLIP_COOLDOWN_MS) {
			return Clutter.EVENT_STOP;
		};

		lastFlip = Date.now();
		pages.set(id, ((pages.get(id) ?? 0) + step + pageCount) % pageCount);
		rerender();
		return Clutter.EVENT_STOP;
	});
};

export function render(context) {
	const {body, settings} = context;

	if (!liveBodies.has(body)) {
		body.connect('destroy', () => liveBodies.delete(body));
		connectPager(body);
	};

	liveBodies.set(body, context);
	build(body, context);

	if (state.fetchId && (settings?.get_string('outage-provider') ?? '') !== state.provider) {
		state.settings = settings;
		fetchData();
	};
	start(settings);
};
