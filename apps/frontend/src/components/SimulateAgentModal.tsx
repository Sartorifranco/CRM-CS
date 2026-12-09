import { useRef } from 'react'
import { Modal } from './Modal.tsx'
import { SimulateAgentChat } from './SimulateAgentChat.tsx'

interface SimulateAgentModalProps {
  profileId: string
  profileName: string
  onClose: () => void
}

export function SimulateAgentModal({ profileId, profileName, onClose }: SimulateAgentModalProps) {
  const inputRef = useRef<HTMLInputElement>(null)
  return (
    <Modal
      open
      title={`Probar ${profileName}`}
      onClose={onClose}
      panelClassName="simulate-modal"
      initialFocusRef={inputRef}
    >
      <SimulateAgentChat profileId={profileId} autoFocus={false} inputRef={inputRef} />
    </Modal>
  )
}
