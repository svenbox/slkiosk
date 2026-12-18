# slkiosk v2

Modulär infoskärm för storskärm - gjord tex för att köra på en Raspberry Pi i kioskläge. Stöder flera kiosker per server, var och en med egen branding, hållplatser och infobands-innehåll. För tex skyltfönster, företag eller andra som vill ha en skärm för att synliggöra avgångstider för närliggande SL-hållplatser. 

## Skärmdumpar

Alla bilder visar en påhittad demo-kiosk ("Café Demo"). Avgångarna är live-data från SL.

### Kiosken – tre grafiska profiler

| Transit | Modern | Bold |
|---|---|---|
| ![Transit](docs/screenshots/kiosk-transit.png) | ![Modern](docs/screenshots/kiosk-modern.png) | ![Bold](docs/screenshots/kiosk-bold.png) |

### Admin

| | |
|---|---|
| **Utseende** – profil, namn, färg och logotyp<br>![Utseende](docs/screenshots/admin-utseende.png) | **Hållplatser** – dra för att byta ordning, välj trafikslag per hållplats<br>![Hållplatser](docs/screenshots/admin-hallplatser.png) |
| **Sök hållplats** – med trafikslag redan i träfflistan<br>![Sök](docs/screenshots/admin-sok-trafikslag.png) | **Widgets** – väder, öppettider och QR-kod, gråa när de är avstängda<br>![Widgets](docs/screenshots/admin-widgets.png) |
| **Infobandet** – kan placeras överst eller nederst, eller stängas av<br>![Infobandet](docs/screenshots/admin-infobandet.png) | |

## Funktioner

- Upp till 4 hållplatser per kiosk, med färg, ikon och valfri gångtid; dra för att byta ordning
- Trafikslag (tunnelbana, buss, spårvagn, tåg, båt) visas i sökningen, och för hållplatser med flera slag kan du välja vilka som ska visas
- **Välj linjer** per hållplats, med färdriktning (som i sthlm_resa): "17 mot Skarpnäck" men inte "17 mot Åkeshov". Alla linjer går att välja, även de som inte går just nu: listan bygger på SL:s avgångar 20 timmar framåt plus linjer som servern sett vid hållplatsen de senaste 90 dygnen, och saknas en linje ändå kan den läggas till för hand. Grupperad per trafikslag med plattform/läge. Inget val = alla linjer
- Tre grafiska profiler (Transit, Modern, Bold), egen bakgrundsfärg och stor logotyp
- Widgets som kan slås av/på: väder (skalar med utrymmet), öppettider (rubrik + tre rader) och QR-kod
- Infobandet kan ligga överst eller nederst, eller stängas av
- Avgångsrader radbryts aldrig; kolumnerna skalar med tavlans bredd

## Innehåll

```
slkiosk/
├── kiosk.html       — infoskärmen (läser config från /api/kiosk/:slug)
├── admin.html       — central adminpanel för alla kiosker
├── proxy.js         — API + CORS-proxy (Node.js)
├── nginx.conf       — slug-routing + API-proxy
├── Dockerfile       — nginx frontend
├── Dockerfile.proxy — Node.js backend
├── docker-compose.yml
├── deploy.sh
└── .env.example
```

## Snabbstart

```bash
git clone https://github.com/DITT-ANVÄNDARNAMN/slkiosk.git
cd slkiosk
cp .env.example .env
# Redigera .env
docker compose up -d
```

## Miljövariabler (.env)

| Variabel     | Beskrivning                          | Standard    |
|--------------|--------------------------------------|-------------|
| `TL_API_KEY` | API-nyckel från trafiklab.se         | —           |
| `ADMIN_PW`   | Lösenord för admin-panelen (krävs, ingen standard) | —           |

## URLs

| URL | Beskrivning |
|-----|-------------|
| `/admin` | Central adminpanel |
| `/:slug` | Kiosk-display, t.ex. `/skarpnacks_frisor` |
| `/api/stop-lines/:id` | Alla linjer vid en hållplats (för linjevalet) |

## Admin

Öppna `https://slkiosk.soxbox.uk/admin` och logga in med `ADMIN_PW`.

### Kunder som sköter sin egen kiosk

Två roller, som servern kontrollerar vid varje anrop:

| Roll | Loggar in med | Får |
|------|---------------|-----|
| Admin | `ADMIN_PW` | Allt: alla kiosker, skapa/ta bort, hantera kundnycklar |
| Kund | Kundnyckel `<slug>.<slumptext>` | Bara sin egen kiosk: redigera inställningar, logotyp och infoband |

Skapa en nyckel under **Kundåtkomst** längst ner på kioskens sida (visas bara en gång; endast SHA-256-hashen sparas, i `auth.json` bredvid `config.json`). Skapar du en ny nyckel slutar den gamla fungera, och **Spärra åtkomst** tar bort den. Kunden loggar in på samma adminsida och hamnar direkt i sin kiosk, utan lista, skapa- eller ta bort-knappar. Kunder kan inte ändra `slug`, `proxy` eller logotypsfältet via config-anropet.

### Skapa en kiosk

1. Klicka **Ny kiosk**
2. Ange organisationsnamn → slug genereras automatiskt
3. Redigera branding, hållplatser och infobandet
4. Spara

### Logo-uppladdning

Admin-sidan accepterar SVG, PNG, WebP och JPEG upp till 2 MB.

- **SVG**: rensas automatiskt — `width`/`height` tas bort, hårda svarta `fill`-färger ersätts med `currentColor` för att fungera med CSS-inversion
- **PNG/JPEG/WebP**: normaliseras via Canvas, konverteras till WebP, skalas ner till max 600px om nödvändigt

Toggla "Originalfärger" för att visa logotypen utan vit inversion (för färgade logotyper på mörk bakgrund).

## Data-struktur

Varje kiosk lagras som en mapp i Docker-volymen `slkiosk-data`:

```
/data/kiosks/
  skarpnacks_frisor/
    config.json    — branding, hållplatser, koordinater
    info.json      — ticker-meddelanden
    logo.svg       — logotyp (valfritt)
```

### config.json

```json
{
  "slug":       "skarpnacks_frisor",
  "brandname":  "Skarpnäcks Frisör",
  "accent":     "#1a2535",
  "accenttext": "#ffffff",
  "brandcolor": false,
  "qr":         "https://foretaget.se",
  "qrlabel":    "Boka tid",
  "stops":      ["740045499", "740065553"],
  "stopNames":  ["Skarpnäck T-bana", "Horisontvägen"],
  "colors":     ["blue", "red"],
  "icons":      ["METRO", "BUS"],
  "stopModes":  [["METRO"], []],
  "stopLines":  [[{ "line": "17", "dc": "2", "mode": "METRO", "label": "Skarpnäck", "dirs": ["Skarpnäck"] }], []],
  "walkStops":  [true, false],
  "theme":      "transit",
  "hideBrandText": false,
  "showWeather": true,
  "showHours":   true,
  "hoursTitle":  "Öppettider",
  "hours":       [{ "d": "Mån–fre", "t": "10–18" }, { "d": "Lör", "t": "10–15" }],
  "showQr":      true,
  "showTicker":  true,
  "tickerPos":   "top",
  "lat":        59.33,
  "lon":        18.06,
  "proxy":      "https://sltavla.soxbox.uk/api/proxy",
  "logoFile":   "logo.svg",
  "logoExt":    "svg"
}
```

### info.json

```json
[
  { "tag": "Info", "text": "Lunch serveras 11:30–13:30" },
  { "tag": "Möte", "text": "Styrelsemöte fredag kl 14:00" }
]
```

Redigera direkt med nano om du föredrar det:
```bash
docker exec -it slkiosk-proxy sh
nano /data/kiosks/skarpnacks_frisor/info.json
```

## Raspberry Pi

Sätt FullpageOS `fullpageosDisplayUrl` till:
```
https://slkiosk.soxbox.uk/skarpnacks_frisor
```

## SWAG

`/config/nginx/proxy-confs/slkiosk.soxbox.uk.conf`:
```nginx
server {
    listen 443 ssl;
    listen [::]:443 ssl;
    server_name slkiosk.*;
    include /config/nginx/ssl.conf;
    client_max_body_size 5m;
    location / {
        include /config/nginx/proxy.conf;
        include /config/nginx/resolver.conf;
        set $upstream_app slkiosk;
        set $upstream_port 8088;
        set $upstream_proto http;
        proxy_pass $upstream_proto://$upstream_app:$upstream_port;
    }
}
```

## API

| Method | Path | Auth | Beskrivning |
|--------|------|------|-------------|
| GET | `/api/whoami` | ✓ | Vilken roll nyckeln har (`master` eller `kiosk` + slug) |
| GET | `/api/kiosks` | ✓ | Lista kiosker (kund: bara sin egen) |
| GET | `/api/stop-index` | — | Alla SL-hållplatser med trafikslag (cache 24 h) |
| POST | `/api/kiosk` | admin | Skapa ny kiosk |
| GET | `/api/kiosk/:slug/config` | — | Hämta config |
| PUT | `/api/kiosk/:slug/config` | ✓ | Spara config (kund: bara egen kiosk) |
| GET | `/api/kiosk/:slug/info` | — | Hämta ticker |
| PUT | `/api/kiosk/:slug/info` | ✓ | Spara ticker |
| POST | `/api/kiosk/:slug/logo` | ✓ | Ladda upp logo (base64 JSON) |
| GET | `/api/kiosk/:slug/logo` | — | Hämta logo-fil |
| POST | `/api/kiosk/:slug/key` | admin | Skapa/återställ kundnyckel (returneras en gång) |
| DELETE | `/api/kiosk/:slug/key` | admin | Spärra kundens åtkomst |
| DELETE | `/api/kiosk/:slug` | admin | Ta bort kiosk |

Auth = `X-Admin-Password`-header med `ADMIN_PW` (admin) eller en kundnyckel. ✓ = admin eller kundens egen kiosk, admin = bara `ADMIN_PW`. Fler än 10 felaktiga försök från samma IP spärras i 15 min.

## Relation till sltavla.soxbox.uk

| | sltavla | slkiosk |
|---|---|---|
| Syfte | Mobilapp, personliga tavlor | Infoskärm, storskärm, Pi |
| Konfiguration | UI + localStorage | Admin-panel + config.json |
| Flera instanser | Per användare | Per slug/organisation |
| Branding | Nej | Ja — logotyp, färg, QR |
| Infobandet | Nej | Ja — redigerbart via admin |

### Linjeval (`stopLines`)

`stopLines[i]` är listan med valda linjer för hållplats `i` (tom eller saknad = alla linjer). Varje val har `line`, och oftast `dc`: SL:s riktningskod, 1 eller 2. Den håller isär "17 mot Skarpnäck" och "17 mot Åkeshov" även när slutstationen varierar. Saknar avgången riktningskod (Trafiklab-id) jämförs slutstationen mot `dirs`. `label` är den vanligaste slutstationen och visas i admin. Filtret används efter `stopModes`. Samma regel används av e-ink-tavlans `departures`-widget.

En linje som lagts till för hand har bara `line` (ingen `dc` och tomma `dirs`), och då visas linjen i alla riktningar.

**Var listan kommer ifrån:** `GET /api/stop-lines/:id` slår ihop två källor per linje och färdriktning:
- SL:s avgångar 20 timmar framåt (`forecast=1200`, sparas i 6 timmar)
- linjer som proxyn sett i kioskernas egna avgångsanrop

Det senare sparas bara för hållplatser som finns i någon kiosk, i `/data/stoplines/<id>.json`, och rensas efter 90 dygn.

**Fält i svaret:** `upcoming: false` betyder att linjen inte har någon avgång närmaste dygnet. `lastSeen` är när linjen senast sågs vid hållplatsen.
