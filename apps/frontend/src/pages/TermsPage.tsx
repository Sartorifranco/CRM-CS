import { Link } from 'react-router-dom'
import { KoraMark } from '../components/KoraMark.tsx'

export function TermsPage() {
  return (
    <main className="legal-page">
      <header className="legal-header">
        <Link to="/register" className="legal-brand">
          <KoraMark size={28} tone="ink" />
          <span className="brand-word">kora</span>
        </Link>
        <nav className="legal-nav">
          <Link to="/legal/privacidad">Política de Privacidad</Link>
          <Link to="/register">Crear cuenta</Link>
        </nav>
      </header>

      <article className="legal-doc">
        <p className="eyebrow">Legal</p>
        <h1 className="h1">Términos y Condiciones de Uso</h1>
        <p className="legal-note">
          Borrador de trabajo. Este texto es un punto de partida razonable para un SaaS B2B chico,
          pero no reemplaza una revisión por un abogado antes de publicarlo o de firmar el primer
          contrato con un cliente real. Completar los campos entre [corchetes] antes de usarlo.
        </p>
        <p className="muted">
          <strong>Última actualización:</strong> [fecha]
        </p>

        <h2>1. Quiénes somos</h2>
        <p>
          [NOMBRE DE LA EMPRESA / RAZÓN SOCIAL], (&quot;nosotros&quot;, &quot;la Plataforma&quot;) opera un servicio de
          software como servicio (SaaS) para la gestión centralizada de conversaciones con clientes
          por distintos canales (WhatsApp, email y otros que se sumen), con respuestas asistidas por
          inteligencia artificial y traspaso a agentes humanos (&quot;el Servicio&quot;). Contacto: [email de
          contacto legal].
        </p>

        <h2>2. Cuenta y uso del Servicio</h2>
        <ul>
          <li>
            Para usar el Servicio, una empresa (&quot;el Cliente&quot;) debe registrar una cuenta y nombrar al
            menos un usuario administrador.
          </li>
          <li>
            El Cliente es responsable de mantener la confidencialidad de las credenciales de sus
            usuarios y de toda actividad que ocurra bajo su cuenta.
          </li>
          <li>
            El Cliente debe tener derecho legítimo para conectar las cuentas de WhatsApp/email que
            vincule al Servicio, y es responsable de que el uso de esos canales cumpla los términos
            de los proveedores correspondientes (Meta/WhatsApp, su proveedor de email, etc.).
          </li>
          <li>
            Está prohibido usar el Servicio para enviar spam, contenido ilegal, o contactar personas
            sin una base legítima para hacerlo.
          </li>
        </ul>

        <h2>3. Planes y facturación</h2>
        <p>
          [Completar cuando se defina el modelo de precios: planes, período de prueba, forma de pago,
          política de cancelación y reembolsos. Mientras no haya un modelo de facturación
          automatizado, aclarar que la facturación es manual y se rige por lo acordado por escrito
          con cada Cliente.]
        </p>

        <h2>4. Datos del Cliente y de sus clientes finales</h2>
        <ul>
          <li>
            El Cliente sigue siendo el titular/responsable de los datos de sus propios clientes
            finales (contactos, conversaciones, contenido de los mensajes) que se procesan a través
            del Servicio. Nosotros actuamos como encargados/procesadores técnicos de esos datos.
          </li>
          <li>
            Usamos proveedores externos para operar el Servicio, entre ellos la API de Anthropic
            (Claude) para generar respuestas automáticas. El contenido de las conversaciones puede
            enviarse a ese proveedor para ese único fin. Ver la{' '}
            <Link to="/legal/privacidad">Política de Privacidad</Link>.
          </li>
          <li>
            Cada Cliente (tenant) solo puede acceder a sus propios datos; el Servicio está diseñado
            para aislar la información entre distintas empresas que lo usan.
          </li>
          <li>
            El Cliente puede pedir la exportación o eliminación de sus datos escribiendo a [email de
            contacto]. Ver tiempos de respuesta en la Política de Privacidad.
          </li>
        </ul>

        <h2>5. Disponibilidad y soporte</h2>
        <p>
          El Servicio se ofrece &quot;tal cual&quot;, sin garantía de disponibilidad del 100%. [Completar con un
          SLA si se llega a ofrecer uno a futuro.] No garantizamos que las respuestas generadas por
          IA sean siempre correctas; el Cliente es responsable de supervisar las conversaciones
          automáticas y de poder tomar el control humano cuando lo considere necesario
          (funcionalidad que el Servicio provee).
        </p>

        <h2>6. Propiedad intelectual</h2>
        <p>
          El software, marca y documentación del Servicio son propiedad de [NOMBRE DE LA EMPRESA]. El
          Cliente conserva todos los derechos sobre sus propios datos y contenidos.
        </p>

        <h2>7. Limitación de responsabilidad</h2>
        <p>
          En la medida permitida por la ley, [NOMBRE DE LA EMPRESA] no será responsable por daños
          indirectos, lucro cesante, o pérdida de datos derivados del uso del Servicio, salvo
          negligencia grave o dolo. [Ajustar con asesoría legal según la jurisdicción final.]
        </p>

        <h2>8. Terminación</h2>
        <p>
          Cualquiera de las partes puede dar de baja la cuenta. Al terminar el contrato, los datos
          del Cliente se conservan por [plazo a definir] y luego se eliminan, salvo pedido expreso de
          borrado inmediato.
        </p>

        <h2>9. Ley aplicable</h2>
        <p>
          Estos términos se rigen por las leyes de la República Argentina. [Ajustar si se vende a
          clientes de otros países y corresponde otra jurisdicción o cláusula de resolución de
          conflictos.]
        </p>

        <h2>10. Contacto</h2>
        <p>Consultas sobre estos términos: [email de contacto].</p>
      </article>
    </main>
  )
}
