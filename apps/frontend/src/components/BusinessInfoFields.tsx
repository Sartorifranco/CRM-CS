import { type BusinessInfo } from '../lib/api.ts'
import { type ChangeEvent } from 'react'

export const EMPTY_BUSINESS_INFO: BusinessInfo = {
  rubro: '',
  descripcion: '',
  zona: '',
  horarios: '',
  mediosDePago: '',
  envios: '',
  web: '',
  otros: '',
}

export function cleanBusinessInfo(form: BusinessInfo): BusinessInfo {
  const cleaned: BusinessInfo = {}
  for (const key of Object.keys(form) as Array<keyof BusinessInfo>) {
    const value = form[key]?.trim()
    if (value) {
      cleaned[key] = value
    }
  }
  return cleaned
}

interface BusinessInfoFieldsProps {
  value: BusinessInfo
  onChange: (next: BusinessInfo) => void
  disabled?: boolean
  /** Campos marcados con `required` en el input y un " *" en el label. */
  required?: Array<keyof BusinessInfo>
  /** Prefijo de los ids para poder tener dos instancias en la misma página. Default "business". */
  idPrefix?: string
}

export function BusinessInfoFields({
  value,
  onChange,
  disabled = false,
  required = [],
  idPrefix = 'business',
}: BusinessInfoFieldsProps) {
  const isRequired = (field: keyof BusinessInfo) => required.includes(field)

  const handleChange = (field: keyof BusinessInfo) => (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    onChange({ ...value, [field]: event.target.value })
  }

  return (
    <>
      <label htmlFor={`${idPrefix}-rubro`}>
        Rubro
        {isRequired('rubro') && ' *'}
      </label>
      <input
        id={`${idPrefix}-rubro`}
        type="text"
        value={value.rubro ?? ''}
        onChange={handleChange('rubro')}
        placeholder="Panadería y confitería"
        disabled={disabled}
        required={isRequired('rubro')}
      />

      <label htmlFor={`${idPrefix}-descripcion`}>
        Qué hacés / qué vendés
        {isRequired('descripcion') && ' *'}
      </label>
      <textarea
        id={`${idPrefix}-descripcion`}
        value={value.descripcion ?? ''}
        onChange={handleChange('descripcion')}
        placeholder="Pan, facturas, tortas por encargo y catering para eventos."
        rows={3}
        disabled={disabled}
        required={isRequired('descripcion')}
      />

      <label htmlFor={`${idPrefix}-zona`}>
        Zona o dirección
        {isRequired('zona') && ' *'}
      </label>
      <input
        id={`${idPrefix}-zona`}
        type="text"
        value={value.zona ?? ''}
        onChange={handleChange('zona')}
        placeholder="Av. Corrientes 1234, CABA"
        disabled={disabled}
        required={isRequired('zona')}
      />

      <label htmlFor={`${idPrefix}-horarios`}>
        Horarios de atención
        {isRequired('horarios') && ' *'}
      </label>
      <textarea
        id={`${idPrefix}-horarios`}
        value={value.horarios ?? ''}
        onChange={handleChange('horarios')}
        placeholder="Lun a sáb de 7 a 20. Dom de 8 a 13."
        rows={2}
        disabled={disabled}
        required={isRequired('horarios')}
      />

      <label htmlFor={`${idPrefix}-medios`}>
        Medios de pago
        {isRequired('mediosDePago') && ' *'}
      </label>
      <input
        id={`${idPrefix}-medios`}
        type="text"
        value={value.mediosDePago ?? ''}
        onChange={handleChange('mediosDePago')}
        placeholder="Efectivo, transferencia, Mercado Pago."
        disabled={disabled}
        required={isRequired('mediosDePago')}
      />

      <label htmlFor={`${idPrefix}-envios`}>
        Envíos o retiro
        {isRequired('envios') && ' *'}
      </label>
      <input
        id={`${idPrefix}-envios`}
        type="text"
        value={value.envios ?? ''}
        onChange={handleChange('envios')}
        placeholder="Retiro en local o envío en CABA."
        disabled={disabled}
        required={isRequired('envios')}
      />

      <label htmlFor={`${idPrefix}-web`}>
        Sitio web o redes
        {isRequired('web') && ' *'}
      </label>
      <input
        id={`${idPrefix}-web`}
        type="text"
        value={value.web ?? ''}
        onChange={handleChange('web')}
        placeholder="instagram.com/tupanderia"
        disabled={disabled}
        required={isRequired('web')}
      />

      <label htmlFor={`${idPrefix}-otros`}>
        Otros datos que la IA tiene que saber
        {isRequired('otros') && ' *'}
      </label>
      <textarea
        id={`${idPrefix}-otros`}
        value={value.otros ?? ''}
        onChange={handleChange('otros')}
        placeholder="Pedidos con 48 hs de anticipación. No hacemos delivery los domingos."
        rows={3}
        disabled={disabled}
        required={isRequired('otros')}
      />
    </>
  )
}
