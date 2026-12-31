import { describe, expect, it } from 'vitest'
import { axisToInternal, fromInternal, toInternal } from './frame.js'

describe('unit and axis conversion', () => {
  it('keeps metres and Z up as they are', () => {
    expect(toInternal({ units: 'm', up: 'z' }, [1, 2, 3])).toEqual([1, 2, 3])
  })

  it('converts millimetres to metres', () => {
    expect(toInternal({ units: 'mm', up: 'z' }, [1000, 2000, 3500])).toEqual([1, 2, 3.5])
  })

  it('maps Y up to Z up: right-handed, the camera at zero yaw looks along -Z (glTF) to +Y', () => {
    expect(toInternal({ units: 'm', up: 'y' }, [1, 2, 3])).toEqual([1, -3, 2])
    // The glTF viewing direction (0, 0, -1) becomes the engine's (0, 1, 0)
    expect(toInternal({ units: 'm', up: 'y' }, [0, 0, -1])).toEqual([0, 1, 0])
    // Right-handed: x cross y = z holds after the map (determinant +1)
    const x = toInternal({ units: 'm', up: 'y' }, [1, 0, 0])
    const y = toInternal({ units: 'm', up: 'y' }, [0, 1, 0])
    const z = toInternal({ units: 'm', up: 'y' }, [0, 0, 1])
    const cross = [x[1] * y[2] - x[2] * y[1], x[2] * y[0] - x[0] * y[2], x[0] * y[1] - x[1] * y[0]]
    expect(cross).toEqual(z.map((v) => v + 0))
  })

  it('round-trips every combination', () => {
    for (const units of ['m', 'mm'] as const) {
      for (const up of ['y', 'z'] as const) {
        const f = { units, up }
        const back = fromInternal(f, toInternal(f, [12.5, -3, 4.25]))
        back.forEach((v, i) => expect(v).toBeCloseTo([12.5, -3, 4.25][i]!, 9))
      }
    }
  })

  it('maps site axes to engine axes', () => {
    expect(axisToInternal({ units: 'm', up: 'z' }, 'y')).toEqual({ index: 1, sign: 1 })
    expect(axisToInternal({ units: 'm', up: 'y' }, 'y')).toEqual({ index: 2, sign: 1 })
    expect(axisToInternal({ units: 'm', up: 'y' }, 'z')).toEqual({ index: 1, sign: -1 })
  })
})
