# Probar y desplegar Kora sin pagar nada

## 1. Verificar el código (reemplaza a GitHub Actions)

Con Docker abierto, en la carpeta del repo (PC o servidor):

```
docker compose -f docker-compose.test.yml build
docker compose -f docker-compose.test.yml run --rm tests
docker compose -f docker-compose.test.yml down
```

Compila todo, aplica las migraciones en una base vacía y corre todas las pruebas. Está bien si
termina con `fail 0`. No toca datos reales. Para correr solo algunas:
`docker compose -f docker-compose.test.yml run --rm tests sh -c "npx prisma migrate deploy && npm test -- whatsapp"`.

## 2. Desplegar en el servidor

Desde la PC, en la rama que se quiere subir:

```
git -c core.autocrlf=false archive --format=tar.gz -o kora.tar.gz HEAD
scp kora.tar.gz root@IP_DEL_SERVIDOR:/root/
ssh root@IP_DEL_SERVIDOR
```

Ya en el servidor:

```
mkdir /root/crm-new && tar -xzf /root/kora.tar.gz -C /root/crm-new
bash /root/crm-new/scripts/desplegar.sh
```

El script prueba, compila, hace backup y recién después cambia de versión. Si la nueva no levanta,
muestra cómo volver a la anterior.

### Activar el cifrado de claves (una sola vez)

Cuando la versión nueva lleve un día andando bien:

```
cd /root/crm
grep -q '^SECRETS_KEY=.' .env || echo "SECRETS_KEY=$(openssl rand -hex 32)" >> .env
docker compose up -d
```

Guardá una copia de esa línea en tu gestor de contraseñas. Después de activarlo no se puede volver a
una versión anterior a diciembre de 2026 sin reconectar los canales o restaurar el backup.

## 3. Probar como si hubiera un cliente

No hace falta ningún cliente ni contratar nada. En orden, de más fácil a más real:

1. **Simulación del asistente** (Configuración → Asistentes): se conversa con la IA sin mandar nada.
2. **Chat web**: instalar el widget en una página propia y escribir desde otro navegador.
3. **Telegram**: crear un bot gratis con @BotFather y escribirle desde el celular.
4. **Email**: una casilla de Gmail nueva con contraseña de aplicación; escribirle desde otra.
5. **WhatsApp por QR**: un número secundario (un chip prepago), nunca el personal ni el de un
   cliente: WhatsApp puede bloquear números conectados así.

Qué revisar en cada canal:

- [ ] La IA contesta una consulta común y no inventa precios.
- [ ] "Quiero hablar con una persona" la deriva, aparece en "Esperan a una persona" y suena el aviso.
- [ ] Respondés desde Kora y llega una sola vez. Con WhatsApp, probá también responder desde el
      teléfono: la IA tiene que callarse.
- [ ] Mandás un audio y una foto: Kora los muestra y no los ignora.
- [ ] Escribís en un grupo donde está el número: Kora no contesta.
- [ ] Reiniciás (`docker compose restart worker-whatsapp`) y WhatsApp vuelve solo, sin QR.
- [ ] Agendás un turno por chat y aparece en Turnos con la hora correcta.

## 4. WhatsApp oficial de Meta, gratis para probar

Meta da un **número de prueba gratuito** al crear una app de desarrollador: manda mensajes a hasta 5
teléfonos que vos agregues, sin verificar una empresa ni cargar tarjeta
(https://developers.facebook.com/docs/whatsapp/cloud-api/get-started/).

Todavía **no se puede usar en Kora**: falta construir el adaptador oficial (recibir por webhook,
enviar por la API y plantillas para escribir fuera de las 24 horas). Para ese momento hace falta:

- La app creada en https://developers.facebook.com con el producto WhatsApp.
- Una dirección https para el webhook: el dominio de Kora, o un túnel gratuito mientras tanto.
- Un token permanente de usuario del sistema (el que da la pantalla inicial vence en 24 horas).

Registrar la empresa y verificarla en Meta recién hace falta para atender clientes reales.
