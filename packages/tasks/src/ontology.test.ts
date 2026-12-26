import { describe, it, expect } from 'vitest'
import { FORGE_SHACL_CLASSES } from './ontology.js'

// The AD4M executor refuses a subject class whose property reuses a synthetic
// instance field.
const SYNTHETIC = ['id', 'baseExpression', 'createdAt', 'updatedAt', 'author', 'timestamp', '__links']

describe('FORGE_SHACL_CLASSES', () => {
  it('names no property after a synthetic instance field', () => {
    for (const [cls, shape] of Object.entries(FORGE_SHACL_CLASSES)) {
      const names = (shape as { properties: { name: string }[] }).properties.map((p) => p.name)
      expect(
        names.filter((n) => SYNTHETIC.includes(n)),
        cls
      ).toEqual([])
    }
  })
})

describe('goal classes', () => {
  const classes = FORGE_SHACL_CLASSES as Record<
    string,
    { target_class: string; properties: Array<{ name: string; collection?: boolean; min_count?: number }> }
  >
  const names = (cls: string) => classes[cls]!.properties.map((p) => p.name)

  it('registers GoalItem and GoalAssessment', () => {
    expect(classes.GoalItem!.target_class).toBe('forge://GoalItem')
    expect(classes.GoalAssessment!.target_class).toBe('forge://GoalAssessment')
  })

  it('holds the target concept pages of a goal as a collection', () => {
    expect(classes.GoalItem!.properties.find((p) => p.name === 'targetConcepts')?.collection).toBe(true)
  })

  it('holds only what a person sets on a GoalItem: no intention text, no stored state', () => {
    expect(names('GoalItem').sort()).toEqual(
      [
        'anchor',
        'created',
        'createdBy',
        'driftVerdict',
        'intentionSource',
        'membrane',
        'parent',
        'targetConcepts'
      ].sort()
    )
  })

  it('keeps the intention and the verdict out of the class a model writes', () => {
    expect(names('GoalAssessment').filter((n) => n.startsWith('intention') || n.includes('erdict'))).toEqual([])
  })
})
