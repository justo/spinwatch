import type { StateCreator } from 'zustand'
import { type Disk, type WakeEvent, api } from '../api'

export type DrivesSlice = {
  drives: Record<number, Disk>
  lastUpdated: Date | null
  latestWakeEvent: WakeEvent | null
  setDrives: (disks: Disk[]) => void
  updateDrive: (patch: Partial<Disk> & { id: number }) => void
  loadDrives: () => Promise<void>
  setLatestWakeEvent: (e: WakeEvent) => void
}

export const createDrivesSlice: StateCreator<DrivesSlice, [], [], DrivesSlice> = (set, get) => ({
  drives: {},
  lastUpdated: null,
  latestWakeEvent: null,

  setDrives: (disks) => {
    const map: Record<number, Disk> = {}
    for (const disk of disks) {
      map[disk.id] = disk
    }
    set({ drives: map, lastUpdated: new Date() })
  },

  updateDrive: (patch) => {
    set((state) => {
      const existing = state.drives[patch.id]
      if (existing === undefined) return state
      return {
        drives: { ...state.drives, [patch.id]: { ...existing, ...patch } },
        lastUpdated: new Date(),
      }
    })
  },

  loadDrives: async () => {
    const disks = await api.getDisks()
    get().setDrives(disks)
  },

  setLatestWakeEvent: (e) => set({ latestWakeEvent: e }),
})
