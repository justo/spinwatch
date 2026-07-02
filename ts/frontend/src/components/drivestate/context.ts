import { createContext, useContext } from 'react';
import { PALETTES, DEFAULT_PALETTE_KEY, type Palette } from '../../lib/powerStates';

export const PaletteContext = createContext<Palette>(PALETTES[DEFAULT_PALETTE_KEY]);
export const usePalette = () => useContext(PaletteContext);

interface HoverState {
	hoverIdx: number | null;
	setHoverIdx: (idx: number | null) => void;
}

export const HoverContext = createContext<HoverState>({ hoverIdx: null, setHoverIdx: () => {} });
export const useHover = () => useContext(HoverContext);
