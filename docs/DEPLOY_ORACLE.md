# Desplegar en Oracle Cloud (Always Free)

Guía para levantar todo el CRM (Postgres, Redis, API, workers y frontend) en una sola VM gratis de
por vida de Oracle Cloud. La parte de crear la cuenta y la VM la tenés que hacer vos (son pasos que
requieren tu tarjeta para verificar identidad, aunque el plan Always Free no cobra nada mientras uses
los recursos dentro de esa categoría). Una vez que la VM está arriba, el resto (instalar Docker y
levantar el stack) son comandos que podés pegar directo.

## 1. Crear la cuenta

1. Entrá a [cloud.oracle.com](https://cloud.oracle.com) y creá una cuenta gratuita ("Start for free").
2. Pide una tarjeta para verificar identidad, pero el plan **Always Free** no te cobra mientras te
   quedes dentro de esos límites (no es una prueba de 30 días: esos recursos son gratis de por vida).
3. Elegí una región. Importante: elegí una donde Oracle tenga capacidad disponible de VMs ARM
   "Always Free" — a veces en algunas regiones da error "Out of capacity" al crear la instancia.
   Si te pasa, probá con otra región al crear la cuenta (la región no se puede cambiar después sin
   crear todo de nuevo).

## 2. Crear la VM (instancia Always Free ARM)

1. En el menú, andá a **Compute → Instances → Create Instance**.
2. Nombre: `crm-prod` (o el que prefieras).
3. **Image and shape**: elegí la shape `VM.Standard.A1.Flex` (ARM, Ampere) y asignale hasta 4 OCPU y
   24 GB de RAM (es lo máximo que entra gratis). Imagen: Ubuntu 22.04 (o la más reciente disponible).
4. **Networking**: dejá que cree una VCN nueva con subred pública, y activá "Assign a public IPv4
   address" para poder entrar por SSH y que el CRM sea accesible desde internet.
5. **Add SSH keys**: generá un par de claves (o subí una pública que ya tengas) — la vas a necesitar
   para entrar por SSH. Guardá la clave privada, no se puede volver a descargar.
6. Creá la instancia y anotá la IP pública que le asigna.

### Si da error "Out of host capacity"

Es muy común con el shape ARM gratis: no hay VMs libres en ese momento en la región, no es un
problema de la cuenta. El asistente de la consola no guarda el progreso si se cierra la sesión, así
que reintentar a mano implica rehacer todo el formulario cada vez. Para evitar eso, el repo trae dos
scripts en Python (`pip install oci`, usan `~/.oci/config` con una API key de tu cuenta — no la SSH
key, es otra, se genera en el perfil de usuario → "Tokens and keys" → "Add API Key"):

- `scripts/oracle-setup-network.py`: crea la VCN, el internet gateway, la subred pública y las reglas
  de seguridad (22/80/443 abiertos). Esto no depende de la capacidad de cómputo, así que funciona al
  primer intento. Corré esto una sola vez y anotá los IDs que imprime al final (`subnet_id`,
  `availability_domain`).
- `scripts/oracle-retry-create-vm.py`: reintenta crear la instancia (`VM.Standard.A1.Flex`, 4 OCPU/24GB)
  cada 90 segundos hasta que Oracle tenga capacidad disponible. Completar arriba del archivo
  `COMPARTMENT_ID` (el tenancy OCID, en el `~/.oci/config`), `SUBNET_ID` y `AVAILABILITY_DOMAIN` (los
  que imprimió el script anterior), `IMAGE_ID` (buscarlo con `oci compute image list` o con el SDK,
  filtrando por Ubuntu 22.04 + shape A1.Flex) y la ruta a una clave pública SSH ya generada
  (`ssh-keygen -t ed25519 -f ~/.ssh/oracle_crm_vm`). Corré `python scripts/oracle-retry-create-vm.py`
  y dejalo corriendo; cuando consiga capacidad, imprime el OCID de la instancia creada y corta solo.

## 3. Abrir los puertos necesarios

Por defecto Oracle bloquea casi todo el tráfico entrante salvo SSH. Hay que abrir los puertos del
CRM en dos lugares (los dos, si falta uno no entra tráfico):

1. **Security List de la VCN** (Networking → Virtual Cloud Networks → tu VCN → Security Lists →
   la lista default): agregar reglas de ingreso (Ingress Rules) para:
   - Puerto 80 (HTTP) y 443 (HTTPS) desde `0.0.0.0/0` — para el frontend.
   - Puerto 22 (SSH) ya debería estar abierto desde que creaste la instancia.
2. **Firewall de Ubuntu dentro de la VM** (`iptables`/`netfilter`, Oracle lo deja con reglas propias
   además de las de la nube): una vez conectado por SSH, correr:
   ```bash
   sudo iptables -I INPUT -p tcp --dport 80 -j ACCEPT
   sudo iptables -I INPUT -p tcp --dport 443 -j ACCEPT
   sudo netfilter-persistent save
   ```

## 4. Conectarte por SSH e instalar Docker

```bash
ssh -i /ruta/a/tu/clave_privada ubuntu@<IP_PUBLICA>

# Actualizar e instalar Docker
sudo apt update && sudo apt upgrade -y
curl -fsSL https://get.docker.com | sudo sh
sudo usermod -aG docker $USER
# Cerrar sesión y volver a entrar por SSH para que el grupo docker tome efecto
exit
ssh -i /ruta/a/tu/clave_privada ubuntu@<IP_PUBLICA>

docker --version
docker compose version
```

## 5. Subir el proyecto y configurarlo

Lo más simple es clonarlo desde el repo de git (si ya lo subiste a GitHub/GitLab) o copiarlo con
`scp`/`rsync` desde tu máquina:

```bash
# Opción A: con git (si el repo está en un remoto)
git clone <url-de-tu-repo> crm
cd crm

# Opción B: copiar desde Windows con scp (desde tu máquina, no desde la VM)
# scp -i clave_privada -r C:\Users\Admin\Desktop\CRM ubuntu@<IP_PUBLICA>:~/crm
```

Configurar las variables de entorno de producción:

```bash
cp .env.production.example .env
nano .env   # completar POSTGRES_PASSWORD, JWT_SECRET (uno largo y random), ANTHROPIC_API_KEY, etc.
```

Generar un `JWT_SECRET` fuerte, por ejemplo:

```bash
openssl rand -base64 48
```

## 6. Levantar todo

```bash
docker compose build
docker compose up -d
docker compose ps        # confirmar que todo quedó "healthy" o "running"
docker compose logs -f backend-api   # ver los logs si algo no arranca
```

Con esto el frontend queda en `http://<IP_PUBLICA>/` y habla con el backend a través del mismo
origen (sin problemas de CORS), tal como está armado el `docker-compose.yml` del repo.

## 7. Dominio y HTTPS (recomendado antes de usarlo con clientes reales)

1. Comprá un dominio (o usá un subdominio gratis tipo DuckDNS/No-IP si es solo para probar) y
   apuntalo con un registro A a la IP pública de la VM.
2. Para HTTPS gratis, lo más simple es poner **Caddy** o **Nginx + Certbot** delante del contenedor
   `frontend` (Caddy renueva los certificados de Let's Encrypt solo, con muy poca configuración).
   Esto es un paso aparte, no viene incluido en el `docker-compose.yml` actual — avisame si querés
   que lo agregue cuando tengas el dominio listo.

## 8. Backups

Oracle Always Free no incluye backups automáticos de disco. El repo trae `scripts/backup-postgres.sh`,
que hace `pg_dump` dentro del contenedor de Postgres, lo comprime en `backups/` (junto al
`docker-compose.yml`), guarda también las imágenes de las tiendas y borra los de más de 7 días. Para programarlo todas las noches en la VM:

```bash
chmod +x scripts/backup-postgres.sh
crontab -e
# agregar esta línea (backup todos los días a las 3am, hora de la VM):
0 3 * * * /ruta/al/repo/scripts/backup-postgres.sh >> /ruta/al/repo/backups/backup.log 2>&1
```

Esto solo guarda los backups **dentro de la misma VM**: si el disco se rompe, se pierden igual. Antes
del primer cliente real hay que sumar una copia afuera. El script ya lo soporta: configurar `rclone`
(por ejemplo con Google Drive, gratis) y poner `BACKUP_REMOTE=gdrive:kora-backups` adelante del
comando en el cron. Guardar también una copia del `.env` fuera del servidor: sin `SECRETS_KEY` las
claves cifradas del backup no se pueden leer.

## Notas

- Esta guía asume todo en **una sola VM** (sin alta disponibilidad ni réplicas). Para la escala de
  arrancar y conseguir los primeros clientes alcanza; si el proyecto crece mucho, en algún momento
  conviene separar la base de datos a un servicio administrado (ej. Neon o RDS) para no perder datos
  si la VM tiene un problema.
- Si Oracle te da error de "Out of capacity" al crear la instancia A1.Flex, es un problema conocido
  de disponibilidad regional, no de tu cuenta — probar en otro horario o, si podés, elegir otra
  región al crear la cuenta.
