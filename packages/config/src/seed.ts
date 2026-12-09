import fs from 'node:fs'
import path from 'node:path'

/**
 * Copy every skill folder of `<seedDir>/skills/` into `<configDir>/skills/`
 * that is not already there. The config dir is the user's private state:
 * nothing in it is ever overwritten, updated or deleted. A missing
 * `<seedDir>/skills` is a no-op. Returns the names copied this run.
 */
export function seedConfigDir(configDir: string, seedDir: string): string[] {
  const seedSkills = path.join(seedDir, 'skills')
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(seedSkills, { withFileTypes: true })
  } catch {
    return []
  }
  const targetSkills = path.join(configDir, 'skills')
  const copied: string[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const target = path.join(targetSkills, entry.name)
    if (fs.existsSync(target)) continue
    fs.mkdirSync(targetSkills, { recursive: true })
    fs.cpSync(path.join(seedSkills, entry.name), target, { recursive: true })
    copied.push(entry.name)
  }
  return copied
}
