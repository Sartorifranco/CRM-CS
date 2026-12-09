import {
  type AssistantSettings,
  type AssistantTono,
  type AssistantTrato,
  type DerivarCuando,
} from '../lib/api.ts'
import { type ChangeEvent } from 'react'

const TONO_OPTIONS: Array<{ value: AssistantTono; label: string }> = [
  { value: 'cercano', label: 'Cercano' },
  { value: 'formal', label: 'Formal' },
]

const TRATO_OPTIONS: Array<{ value: AssistantTrato; label: string }> = [
  { value: 'vos', label: 'De vos' },
  { value: 'tu', label: 'De tú' },
  { value: 'usted', label: 'De usted' },
]

export interface AssistantVoice {
  nombreAsistente: string
  tono: AssistantTono
  trato: AssistantTrato
}

export function parseAssistantSettings(value: unknown): {
  nombreAsistente: string
  tono: AssistantTono
  trato: AssistantTrato
  derivarCuando: DerivarCuando[]
  derivarOtros: string
} {
  const defaults = {
    nombreAsistente: '',
    tono: 'cercano' as AssistantTono,
    trato: 'vos' as AssistantTrato,
    derivarCuando: ['reclamo', 'pide_persona', 'no_sabe'] as DerivarCuando[], // Default for consistency with original
    derivarOtros: '',
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return defaults
  }
  const record = value as Record<string, unknown>
  const tono =
    record.tono === 'cercano' || record.tono === 'formal' ? record.tono : defaults.tono
  const trato =
    record.trato === 'vos' || record.trato === 'tu' || record.trato === 'usted'
      ? record.trato
      : defaults.trato
  const validDerivar = new Set<DerivarCuando>([
    'reclamo',
    'pide_persona',
    'no_sabe',
    'pagos_facturas',
    'datos_sensibles',
  ])
  const derivarCuando = Array.isArray(record.derivarCuando)
    ? record.derivarCuando.filter(
        (item): item is DerivarCuando =>
          typeof item === 'string' && validDerivar.has(item as DerivarCuando),
      )
    : defaults.derivarCuando
  return {
    nombreAsistente:
      typeof record.nombreAsistente === 'string' ? record.nombreAsistente : '',
    tono,
    trato,
    derivarCuando,
    derivarOtros: typeof record.derivarOtros === 'string' ? record.derivarOtros : '',
  }
}

export function buildAssistantSettingsPayload(input: {
  nombreAsistente: string
  tono: AssistantTono
  trato: AssistantTrato
  derivarCuando: DerivarCuando[]
  derivarOtros: string
}): AssistantSettings {
  const settings: AssistantSettings = {
    tono: input.tono,
    trato: input.trato,
    derivarCuando: input.derivarCuando,
  }
  const nombre = input.nombreAsistente.trim()
  if (nombre) {
    settings.nombreAsistente = nombre
  }
  const otros = input.derivarOtros.trim()
  if (otros) {
    settings.derivarOtros = otros
  }
  return settings
}

interface AssistantVoiceFieldsProps {
  value: AssistantVoice
  onChange: (next: AssistantVoice) => void
  disabled?: boolean
  idPrefix?: string
}

export function AssistantVoiceFields({
  value,
  onChange,
  disabled = false,
  idPrefix = 'voice',
}: AssistantVoiceFieldsProps) {
  const handleChange = (field: keyof AssistantVoice) => (event: ChangeEvent<HTMLInputElement>) => {
    onChange({ ...value, [field]: event.target.value })
  }

  return (
    <fieldset className="autonomy-options">
      <legend>Cómo habla</legend>
      <label htmlFor={`${idPrefix}-nombre-asistente`}>Nombre con el que se presenta</label>
      <input
        id={`${idPrefix}-nombre-asistente`}
        type="text"
        value={value.nombreAsistente ?? ''}
        onChange={handleChange('nombreAsistente')}
        placeholder="Sofi"
        disabled={disabled}
      />

      <p className="assistant-field-label">Tono</p>
      {TONO_OPTIONS.map((option) => (
        <label
          key={option.value}
          className="autonomy-option-label"
          htmlFor={`${idPrefix}-tono-${option.value}`}
        >
          <input
            id={`${idPrefix}-tono-${option.value}`}
            type="radio"
            name={`${idPrefix}-tono`}
            value={option.value}
            checked={value.tono === option.value}
            onChange={() => onChange({ ...value, tono: option.value })}
            disabled={disabled}
          />
          {option.label}
        </label>
      ))}

      <p className="assistant-field-label">Trato</p>
      {TRATO_OPTIONS.map((option) => (
        <label
          key={option.value}
          className="autonomy-option-label"
          htmlFor={`${idPrefix}-trato-${option.value}`}
        >
          <input
            id={`${idPrefix}-trato-${option.value}`}
            type="radio"
            name={`${idPrefix}-trato`}
            value={option.value}
            checked={value.trato === option.value}
            onChange={() => onChange({ ...value, trato: option.value })}
            disabled={disabled}
          />
          {option.label}
        </label>
      ))}
    </fieldset>
  )
}
