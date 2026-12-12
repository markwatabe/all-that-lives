import type { Meta } from './data';
import { packBorders, packCells } from './map-packing';

let grid: Uint32Array | undefined;
self.onmessage = ({ data }: MessageEvent<{ meta: Meta; bytes: Uint8Array }>) => {
	if (!grid) {
		const cells = packCells(data.meta, data.bytes);
		// Picking and the border pass both need the grid. Copy it here, off
		// the UI thread, and transfer everything else without copying.
		grid = cells.grid;
		self.postMessage(cells, { transfer: [cells.col.buffer, cells.row.buffer, cells.colors.buffer] });
	} else {
		const detail = packBorders(data.meta, grid, data.bytes);
		self.postMessage(detail, { transfer: [detail.borders.buffer, ...detail.mips.map((level) => level.data.buffer)] });
	}
};
