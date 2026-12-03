# QLine

Aplicación web para gestionar turnos: panel del cajero, acceso de clientes mediante QR, estado en tiempo real y avisos de proximidad.

## Despliegue en Render

El repositorio incluye `render.yaml` para crear un servicio web desde el blueprint:

1. En Render, elige **New → Blueprint** y conecta este repositorio.
2. Confirma la creación del servicio. Render construye el contenedor desde el `Dockerfile`.
3. Abre el dominio HTTPS que Render asigne. El panel está en `/admin.html`; el QR llevará a `/ticket.html` en ese mismo dominio.

El QR usa el host de la solicitud cuando `PUBLIC_BASE_URL` queda vacío, así que funciona con el dominio asignado por la plataforma. Para fijar otro dominio, define `PUBLIC_BASE_URL` como URL completa, por ejemplo `https://turnos.example.com`.

## Ejecutar localmente con Docker

```sh
docker compose up --build
```

- Panel del cajero: http://localhost:3000/admin.html
- Página del cliente: http://localhost:3000/ticket.html

Para abrirlo desde otros equipos de la misma red, abre `/admin.html` usando la IP LAN del PC anfitrión (no `localhost`). Deja `PUBLIC_BASE_URL` vacío para que el QR tome el host usado por el panel, o configura la IP actual en el archivo `.env`.

## Ejecutar sin Docker

Requiere Node.js 20 o posterior.

```sh
npm ci
npm start
```

## Configuración

Copia `.env.example` a `.env` para personalizar el puerto, la URL pública o las claves VAPID para notificaciones web. Nunca publiques `.env`, certificados TLS privados ni datos de ejecución.

Las plataformas de despliegue pueden usar almacenamiento efímero. La fila activa y los certificados locales pueden reiniciarse al recrear el servicio; configura un disco persistente si necesitas conservar el estado.

## Tokens locales

La instalación empieza con 500 tokens compartidos. Cada turno nuevo consume uno y el saldo se conserva en `data/state.json`. Al agotarse, la API bloquea nuevos turnos y la página del cliente informa que se deben comprar más. Después de la compra, el cajero puede agregar la cantidad desde el panel. La recarga es manual; no hay pagos integrados.

## API

- `POST /api/join { "name": "..." }` asigna turno y consume un token.
- `POST /api/admin/tokens/add { "amount": 500 }` agrega tokens después de una compra.
- `GET /api/state/public?ticket=N` devuelve estado sin nombres.
- `GET /api/state/admin` devuelve estado administrativo.
- `GET /api/qr?base=...` genera el QR.
- Sockets de tiempo real: `admin:update`, `queue:update`, `ticket:update`.

## Seguridad

La aplicación no incorpora autenticación para el panel administrativo. Despliega solo en un entorno controlado hasta añadir acceso protegido.
