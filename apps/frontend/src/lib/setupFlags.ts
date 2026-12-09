const DISMISSED_PREFIX = 'kora.setup.dismissed'
const SIMULATED_PREFIX = 'kora.setup.simulated'

function storageKey(prefix: string, userId: string): string {
  return `${prefix}.${userId}`
}

function readFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === '1'
  } catch {
    return false
  }
}

function writeFlag(key: string): void {
  try {
    localStorage.setItem(key, '1')
  } catch {
    // En modo privado localStorage puede fallar. El checklist se vuelve a mostrar.
  }
}

export function isSetupDismissed(userId: string): boolean {
  return readFlag(storageKey(DISMISSED_PREFIX, userId))
}

export function dismissSetup(userId: string): void {
  writeFlag(storageKey(DISMISSED_PREFIX, userId))
}

export function isSimulationTried(userId: string): boolean {
  return readFlag(storageKey(SIMULATED_PREFIX, userId))
}

export function markSimulationTried(userId: string): void {
  writeFlag(storageKey(SIMULATED_PREFIX, userId))
}
