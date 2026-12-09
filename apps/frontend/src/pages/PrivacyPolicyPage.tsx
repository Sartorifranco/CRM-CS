import { Link } from 'react-router-dom'
import { KoraMark } from '../components/KoraMark.tsx'

export function PrivacyPolicyPage() {
  return (
    <main className="legal-page">
      <header className="legal-header">
        <Link to="/register" className="legal-brand">
          <KoraMark size={28} tone="ink" />
          <span className="brand-word">kora</span>
        </Link>
        <nav className="legal-nav">
          <Link to="/legal/terminos">Términos y Condiciones</Link>
          <Link to="/register">Crear cuenta</Link>
        </nav>
      </header>

      <article className="legal-doc">
        <p className="eyebrow">Legal</p>
        <h1 className="h1">Política de Privacidad</h1>
        <p className="legal-note">
          Borrador de trabajo, pensado como punto de partida alineado a la Ley 25.326 de Protección
          de Datos Personales (Argentina) y a principios generales de privacidad razonables para un
          SaaS B2B. No reemplaza una revisión legal antes de publicarlo. Completar los [corchetes].
        </p>
        <p className="muted">
          <strong>Última actualización:</strong> [fecha]
        </p>

        <h2>1. Qué datos procesamos</h2>
        <p>El Servicio procesa dos tipos de datos distintos:</p>
        <p>
          <strong>
            a) Datos de la cuenta del Cliente (la empresa que contrata el Servicio) y sus
            usuarios/agentes:
          </strong>{' '}
          nombre, email y contraseña (guardada siempre con hash, nunca en texto plano) de cada
          usuario que usa la plataforma.
        </p>
        <p>
          <strong>b) Datos de los clientes finales del Cliente</strong>, que llegan a través de los
          canales que el Cliente conecta (WhatsApp, email): nombre o identificador de contacto,
          número de teléfono o dirección de email, y el contenido de los mensajes intercambiados.
          Sobre estos datos, el Cliente es el responsable/titular, y nosotros actuamos como
          encargados de tratamiento, procesándolos únicamente para prestar el Servicio (mostrar la
          conversación, generar respuestas sugeridas o automáticas, permitir que un agente humano
          la continúe).
        </p>

        <h2>2. Para qué usamos los datos</h2>
        <ul>
          <li>
            Operar el Servicio: mostrar la bandeja de conversaciones, enviar y recibir mensajes por
            los canales conectados, generar respuestas automáticas con inteligencia artificial.
          </li>
          <li>Autenticación y seguridad de las cuentas.</li>
          <li>
            Comunicaciones operativas con el Cliente (ej. recuperación de contraseña, invitaciones a
            nuevos agentes, avisos de servicio).
          </li>
          <li>
            No usamos los datos de conversaciones de los clientes finales del Cliente para entrenar
            modelos de IA propios ni de terceros, ni los vendemos ni compartimos con fines
            publicitarios.
          </li>
        </ul>

        <h2>3. Con quién compartimos datos (proveedores / subencargados)</h2>
        <p>
          Para operar el Servicio, el contenido de las conversaciones puede enviarse a los siguientes
          proveedores, únicamente para los fines indicados:
        </p>
        <ul>
          <li>
            <strong>Anthropic (API de Claude):</strong> recibe el texto de la conversación y la base
            de conocimiento configurada por el Cliente para generar una respuesta sugerida o
            automática. Según la política vigente de Anthropic para uso vía API, este contenido no
            se usa para entrenar sus modelos. [Verificar y enlazar la política de Anthropic vigente
            al momento de publicar esto.]
          </li>
          <li>
            <strong>Infraestructura de hosting</strong> donde corre el Servicio (actualmente Oracle
            Cloud Infrastructure).
          </li>
          <li>[Agregar cualquier otro proveedor que se sume: envío de email, SMS, etc.]</li>
        </ul>
        <p>No compartimos datos personales con terceros para fines de publicidad ni los vendemos.</p>

        <h2>4. Dónde se almacenan los datos</h2>
        <p>
          Los datos se almacenan en una base de datos Postgres en la infraestructura del Servicio,
          con aislamiento lógico por empresa (cada Cliente solo puede acceder a sus propios datos).
          [Completar la región/país del servidor una vez definida.]
        </p>

        <h2>5. Cuánto tiempo conservamos los datos</h2>
        <p>
          Mientras la cuenta del Cliente esté activa. Si el Cliente da de baja su cuenta, los datos
          se conservan por [plazo a definir, ej. 30 días] para permitir recuperación ante un error, y
          luego se eliminan de forma permanente, salvo pedido expreso de borrado inmediato.
        </p>

        <h2>6. Derechos de los titulares de los datos</h2>
        <p>
          Tanto los usuarios del Cliente como los clientes finales cuyos datos se procesan a través
          del Servicio pueden ejercer sus derechos de acceso, rectificación y supresión de datos
          personales (Ley 25.326, Art. 14 a 16) escribiendo a [email de contacto]. Las solicitudes
          sobre datos de clientes finales de un Cliente en particular se canalizan a través de ese
          Cliente, salvo que la ley exija otra cosa.
        </p>
        <p>
          La Agencia de Acceso a la Información Pública (AAIP), autoridad de control en Argentina, es
          el organismo ante el cual se puede presentar una queja relacionada con el tratamiento de
          datos personales.
        </p>

        <h2>7. Seguridad</h2>
        <p>
          Las contraseñas se almacenan con hash (bcrypt), las sesiones usan tokens firmados (JWT) y
          cada empresa Cliente solo puede acceder a sus propios datos (aislamiento multi-tenant).
          [Agregar detalles de cifrado en tránsito/HTTPS una vez que el deploy tenga certificado SSL
          configurado.]
        </p>

        <h2>8. Contacto</h2>
        <p>
          Consultas sobre esta política o pedidos de acceso/baja de datos: [email de contacto].
        </p>
      </article>
    </main>
  )
}
