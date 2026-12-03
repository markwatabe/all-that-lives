// Pan / zoom camera for the atlas. Positions are in cells; zoom is CSS pixels per cell.

export interface View {
	x: number;
	y: number;
	zoom: number;
}

export type Box = [number, number, number, number];

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/**
 * Smooth zoom-and-pan path between two views (van Wijk & Nuij, "Smooth and
 * efficient zooming and panning"): pulls back just enough that the journey
 * stays legible, then dives in.
 */
function zoomPath(a: View, b: View, viewportPx: number) {
	const rho = Math.SQRT2;
	const w0 = viewportPx / a.zoom;
	const w1 = viewportPx / b.zoom;
	const dx = b.x - a.x;
	const dy = b.y - a.y;
	const d2 = dx * dx + dy * dy;
	if (d2 < 1e-9) {
		const S = Math.log(w1 / w0) / rho;
		return {
			length: Math.abs(S),
			at: (t: number): View => ({ x: a.x + t * dx, y: a.y + t * dy, zoom: viewportPx / (w0 * Math.exp(rho * t * S)) }),
		};
	}
	const d1 = Math.sqrt(d2);
	const b0 = (w1 * w1 - w0 * w0 + 4 * d2) / (2 * w0 * 2 * d1);
	const b1 = (w1 * w1 - w0 * w0 - 4 * d2) / (2 * w1 * 2 * d1);
	const r0 = Math.log(Math.sqrt(b0 * b0 + 1) - b0);
	const r1 = Math.log(Math.sqrt(b1 * b1 + 1) - b1);
	const S = (r1 - r0) / rho;
	return {
		length: Math.abs(S),
		at: (t: number): View => {
			const s = t * S;
			const coshr0 = Math.cosh(r0);
			const u = (w0 / (2 * d1)) * (coshr0 * Math.tanh(rho * s + r0) - Math.sinh(r0));
			return { x: a.x + u * dx, y: a.y + u * dy, zoom: viewportPx / ((w0 * coshr0) / Math.cosh(rho * s + r0)) };
		},
	};
}

const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2);

export class Camera {
	view: View = { x: 0, y: 0, zoom: 1 };
	vw = 1;
	vh = 1;
	minZoom = 0.1;
	maxZoom = 72;
	bounds: Box = [0, 0, 1, 1];
	/** Skip animated flights (prefers-reduced-motion). */
	instant = false;

	private flight: { at: (t: number) => View; t0: number; dur: number } | null = null;
	/** Wheel zoom eases toward a goal while keeping one world point pinned under the cursor. */
	private goal: { zoom: number; wx: number; wy: number; sx: number; sy: number } | null = null;
	private vx = 0;
	private vy = 0;
	private gliding = false;

	setViewport(w: number, h: number) {
		this.vw = Math.max(1, w);
		this.vh = Math.max(1, h);
	}

	toWorld(sx: number, sy: number): [number, number] {
		const v = this.view;
		return [v.x + (sx - this.vw / 2) / v.zoom, v.y + (sy - this.vh / 2) / v.zoom];
	}

	toScreen(wx: number, wy: number): [number, number] {
		const v = this.view;
		return [(wx - v.x) * v.zoom + this.vw / 2, (wy - v.y) * v.zoom + this.vh / 2];
	}

	/** The view that frames `box` with `pad` (fraction of the viewport) to spare. */
	fit(box: Box, pad = 0.07, inset: [number, number, number, number] = [0, 0, 0, 0]): View {
		const availW = Math.max(40, this.vw - inset[1] - inset[3]);
		const availH = Math.max(40, this.vh - inset[0] - inset[2]);
		const bw = Math.max(1e-3, box[2] - box[0]);
		const bh = Math.max(1e-3, box[3] - box[1]);
		const zoom = clamp(Math.min((availW * (1 - 2 * pad)) / bw, (availH * (1 - 2 * pad)) / bh), this.minZoom, this.maxZoom);
		const cx = (box[0] + box[2]) / 2 - (inset[3] - inset[1]) / 2 / zoom;
		const cy = (box[1] + box[3]) / 2 - (inset[0] - inset[2]) / 2 / zoom;
		return { x: cx, y: cy, zoom };
	}

	private constrain() {
		const v = this.view;
		v.zoom = clamp(v.zoom, this.minZoom, this.maxZoom);
		v.x = clamp(v.x, this.bounds[0], this.bounds[2]);
		v.y = clamp(v.y, this.bounds[1], this.bounds[3]);
	}

	stop() {
		this.flight = null;
		this.goal = null;
		this.gliding = false;
	}

	jump(v: View) {
		this.stop();
		this.view = { ...v };
		this.constrain();
	}

	flyTo(to: View, now: number) {
		this.stop();
		const target = { ...to, zoom: clamp(to.zoom, this.minZoom, this.maxZoom) };
		if (this.instant) {
			this.view = target;
			this.constrain();
			return;
		}
		const path = zoomPath(this.view, target, Math.min(this.vw, this.vh));
		const dur = clamp(path.length * 420, 380, 1500);
		this.flight = { at: path.at, t0: now, dur };
	}

	zoomAt(sx: number, sy: number, factor: number) {
		this.flight = null;
		this.gliding = false;
		const base = this.goal ? this.goal.zoom : this.view.zoom;
		const [wx, wy] = this.toWorld(sx, sy);
		this.goal = { zoom: clamp(base * factor, this.minZoom, this.maxZoom), wx, wy, sx, sy };
	}

	/** Immediate zoom about a screen point (pinch gestures). */
	scaleAt(sx: number, sy: number, factor: number) {
		this.stop();
		const [wx, wy] = this.toWorld(sx, sy);
		this.view.zoom = clamp(this.view.zoom * factor, this.minZoom, this.maxZoom);
		this.view.x = wx - (sx - this.vw / 2) / this.view.zoom;
		this.view.y = wy - (sy - this.vh / 2) / this.view.zoom;
		this.constrain();
	}

	panBy(dxPx: number, dyPx: number) {
		this.flight = null;
		this.goal = null;
		this.gliding = false;
		this.view.x -= dxPx / this.view.zoom;
		this.view.y -= dyPx / this.view.zoom;
		this.constrain();
	}

	/** Let go of a drag with some speed (CSS px per ms). */
	fling(vxPx: number, vyPx: number) {
		if (Math.hypot(vxPx, vyPx) < 0.08) return;
		this.vx = vxPx;
		this.vy = vyPx;
		this.gliding = true;
	}

	get moving() {
		return !!(this.flight || this.goal || this.gliding);
	}

	/** Advances any animation. Returns true while the view is still changing. */
	update(now: number, dt: number): boolean {
		if (this.flight) {
			const t = clamp((now - this.flight.t0) / this.flight.dur, 0, 1);
			this.view = this.flight.at(ease(t));
			if (t >= 1) this.flight = null;
			this.constrain();
			return true;
		}
		if (this.goal) {
			const g = this.goal;
			const k = 1 - Math.exp(-dt / 70);
			const lz = Math.log(this.view.zoom) + (Math.log(g.zoom) - Math.log(this.view.zoom)) * k;
			let z = Math.exp(lz);
			if (Math.abs(Math.log(g.zoom / z)) < 0.002) {
				z = g.zoom;
				this.goal = null;
			}
			this.view.zoom = z;
			this.view.x = g.wx - (g.sx - this.vw / 2) / z;
			this.view.y = g.wy - (g.sy - this.vh / 2) / z;
			this.constrain();
			return true;
		}
		if (this.gliding) {
			this.view.x -= (this.vx * dt) / this.view.zoom;
			this.view.y -= (this.vy * dt) / this.view.zoom;
			const decay = Math.exp(-dt / 260);
			this.vx *= decay;
			this.vy *= decay;
			if (Math.hypot(this.vx, this.vy) < 0.01) this.gliding = false;
			this.constrain();
			return true;
		}
		return false;
	}
}
