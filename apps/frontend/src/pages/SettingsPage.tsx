import { useState, useEffect, useCallback } from 'react'
import { useSearchParams } from 'react-router-dom'
import { ApiError, apiFetch } from '../lib/api.ts'
import { WhatsAppNumbers } from '../components/WhatsAppSettings.tsx'
import { EmailSettings } from '../components/EmailSettings.tsx'
import { WebChatSettings } from '../components/WebChatSettings.tsx'
import { TelegramSettings } from '../components/TelegramSettings.tsx'
import { MercadoLibreSettings } from '../components/MercadoLibreSettings.tsx'
import { AgentProfilesSettings } from '../components/AgentProfilesSettings.tsx'
import { TeamSettings } from '../components/TeamSettings.tsx'
import { AccountSettings } from '../components/AccountSettings.tsx'
import { BillingSettings } from '../components/BillingSettings.tsx'
import { ProductsSettings } from '../components/ProductsSettings.tsx'
import { PaymentIntegrationSettings } from '../components/PaymentIntegrationSettings.tsx'
import { CustomActionsSettings } from '../components/CustomActionsSettings.tsx'

export interface Channel {
  id: string
  type: 'whatsapp' | 'email' | 'webchat' | 'telegram' | 'mercadolibre'
  /** "Ventas", "Administración"… vacío si no tiene. */
  name?: string
  account?: string
  greeting?: string
  accentColor?: string
  status: 'disconnected' | 'pending_qr' | 'connected' | 'error'
}

type SettingsTab =
  | 'channels'
  | 'agents'
  | 'integrations'
  | 'team'
  | 'account'
  | 'products'
  | 'billing'

const SETTINGS_TABS: { id: SettingsTab; label: string }[] = [
  { id: 'channels', label: 'Canales' },
  { id: 'agents', label: 'Asistentes de IA' },
  { id: 'integrations', label: 'Integraciones' },
  { id: 'team', label: 'Equipo' },
  { id: 'account', label: 'Cuenta' },
  { id: 'products', label: 'Servicios de Kora' },
  { id: 'billing', label: 'Facturación' },
]

function tabFromQuery(value: string | null): SettingsTab | null {
  return SETTINGS_TABS.find((tab) => tab.id === value)?.id ?? null
}

export function SettingsPage() {
  const [searchParams] = useSearchParams()
  const requestedTab = tabFromQuery(searchParams.get('tab'))
  const [activeTab, setActiveTab] = useState<SettingsTab>(requestedTab ?? 'channels')

  useEffect(() => {
    if (requestedTab) {
      setActiveTab(requestedTab)
    }
  }, [requestedTab])
  const [whatsappChannels, setWhatsappChannels] = useState<Channel[]>([])
  const [emailChannel, setEmailChannel] = useState<Channel | null>(null)
  const [webChatChannel, setWebChatChannel] = useState<Channel | null>(null)
  const [telegramChannel, setTelegramChannel] = useState<Channel | null>(null)
  const [mercadoLibreChannels, setMercadoLibreChannels] = useState<Channel[]>([])
  const [loadingError, setLoadingError] = useState<string | null>(null)
  const [isLoading, setIsLoading] = useState(true)

  const fetchInitialData = useCallback(async () => {
    setIsLoading(true)
    setLoadingError(null)
    try {
      const channels = await apiFetch<Channel[]>('/channels')
      setWhatsappChannels(channels.filter((c) => c.type === 'whatsapp'))
      setEmailChannel(channels.find((c) => c.type === 'email') || null)
      setWebChatChannel(channels.find((c) => c.type === 'webchat') || null)
      setTelegramChannel(channels.find((c) => c.type === 'telegram') || null)
      setMercadoLibreChannels(channels.filter((c) => c.type === 'mercadolibre'))
    } catch (caught) {
      setLoadingError(
        caught instanceof ApiError
          ? caught.message
          : 'Error al cargar la configuración inicial.',
      )
      console.error('Error fetching initial settings:', caught)
    } finally {
      setIsLoading(false)
    }
  }, [])

  useEffect(() => {
    fetchInitialData()
  }, [fetchInitialData])

  const handleChannelUpdate = useCallback((updatedChannel: Channel) => {
    if (updatedChannel.type === 'whatsapp') {
      // Puede haber varios números: se actualiza el que corresponde o se agrega al final.
      setWhatsappChannels((current) =>
        current.some((channel) => channel.id === updatedChannel.id)
          ? current.map((channel) =>
              channel.id === updatedChannel.id ? { ...channel, ...updatedChannel } : channel,
            )
          : [...current, updatedChannel],
      )
    } else if (updatedChannel.type === 'email') {
      setEmailChannel(updatedChannel)
    } else if (updatedChannel.type === 'webchat') {
      setWebChatChannel(updatedChannel)
    } else if (updatedChannel.type === 'telegram') {
      setTelegramChannel(updatedChannel)
    } else if (updatedChannel.type === 'mercadolibre') {
      setMercadoLibreChannels((current) =>
        current.some((channel) => channel.id === updatedChannel.id)
          ? current.map((channel) =>
              channel.id === updatedChannel.id ? { ...channel, ...updatedChannel } : channel,
            )
          : [...current, updatedChannel],
      )
    }
  }, [])

  return (
    <div className="settings-page page-enter">
      <div className="inbox-head">
        <div>
          <p className="eyebrow">Empresa</p>
          <h1 className="h1">Configuración</h1>
          <p className="muted">
            Configurá los canales, la inteligencia artificial y la suscripción del equipo.
          </p>
        </div>
      </div>

      {isLoading ? (
        <p className="muted">Cargando configuración...</p>
      ) : (
        <>
          {loadingError && (
            <p className="form-error" role="alert">
              {loadingError}
            </p>
          )}

          <div className="settings-tabs" role="tablist" aria-label="Secciones de configuración">
            {SETTINGS_TABS.map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                id={`settings-tab-${tab.id}`}
                className={activeTab === tab.id ? 'settings-tab is-active' : 'settings-tab'}
                aria-selected={activeTab === tab.id}
                aria-controls={`settings-panel-${tab.id}`}
                onClick={() => setActiveTab(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div hidden={activeTab !== 'channels'}>
            <div
              className="settings-panel"
              role="tabpanel"
              id="settings-panel-channels"
              aria-labelledby="settings-tab-channels"
            >
              <WhatsAppNumbers channels={whatsappChannels} onChannelUpdate={handleChannelUpdate} />
              <EmailSettings channel={emailChannel} onChannelUpdate={handleChannelUpdate} />
              <WebChatSettings channel={webChatChannel} onChannelUpdate={handleChannelUpdate} />
              <TelegramSettings channel={telegramChannel} onChannelUpdate={handleChannelUpdate} />
              <MercadoLibreSettings channels={mercadoLibreChannels} onChannelUpdate={handleChannelUpdate} />
            </div>
          </div>
          <div hidden={activeTab !== 'agents'}>
            <div
              className="settings-panel"
              role="tabpanel"
              id="settings-panel-agents"
              aria-labelledby="settings-tab-agents"
            >
              <AgentProfilesSettings />
            </div>
          </div>
          <div hidden={activeTab !== 'integrations'}>
            <div
              className="settings-panel"
              role="tabpanel"
              id="settings-panel-integrations"
              aria-labelledby="settings-tab-integrations"
            >
              <PaymentIntegrationSettings />
              <CustomActionsSettings />
            </div>
          </div>
          <div hidden={activeTab !== 'team'}>
            <div
              className="settings-panel"
              role="tabpanel"
              id="settings-panel-team"
              aria-labelledby="settings-tab-team"
            >
              <TeamSettings />
            </div>
          </div>
          <div hidden={activeTab !== 'account'}>
            <div
              className="settings-panel"
              role="tabpanel"
              id="settings-panel-account"
              aria-labelledby="settings-tab-account"
            >
              <AccountSettings />
            </div>
          </div>
          <div hidden={activeTab !== 'products'}>
            <div
              className="settings-panel"
              role="tabpanel"
              id="settings-panel-products"
              aria-labelledby="settings-tab-products"
            >
              <ProductsSettings />
            </div>
          </div>
          <div hidden={activeTab !== 'billing'}>
            <div
              className="settings-panel"
              role="tabpanel"
              id="settings-panel-billing"
              aria-labelledby="settings-tab-billing"
            >
              <BillingSettings />
            </div>
          </div>
        </>
      )}
    </div>
  )
}
