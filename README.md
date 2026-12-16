# Hall Escape – Das Stadträtsel-Abenteuer

Offizielle Website für **Hall Escape** in Schwäbisch Hall (`https://hall-escape.de`).

- **Website:** Stadträtsel & Outdoor Escape Game
- **Treffpunkt:** Friedrichstraße 19, 74523 Schwäbisch Hall
- **Hosting & Serverless:** Netlify (statisches Frontend + Netlify Forms + Netlify Functions)
- **Gutschein-Shop:** Stripe Checkout, automatische DIN-A4-PDF-Generierung (`pdf-lib`), Google Sheets Gutschein-Datenbank & SMTP-Versand (`nodemailer`)

## Entwicklung & Befehle

```bash
# Abhängigkeiten installieren
npm install

# Tailwind CSS kompilieren
npm run build

# Automatisierte PDF- & Backend-Tests ausführen
npm test
```

## Umgebungsvariablen für den Gutschein-Shop

Alle benötigten Umgebungsvariablen sind in `.env.example` dokumentiert und werden im Netlify-Dashboard unter **Site configuration → Environment variables** hinterlegt:

- **Stripe:** `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`
- **Google Sheets:** `GOOGLE_SHEETS_ID`, `GOOGLE_SHEETS_TAB`, `GOOGLE_SHEETS_BOOKINGS_TAB`, `GOOGLE_SERVICE_ACCOUNT_EMAIL`, `GOOGLE_PRIVATE_KEY`
- **SMTP (`info@hall-escape.de`):** `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM`, `MAIL_NOTIFY_TO`
- **Mobiler Gutschein-Scanner (`/check.html`):** `ADMIN_SECRET` (selbst gewählter Zugangscode für Kamera-Scan & Status-Update), optional `ADMIN_SESSION_VERSION`
- **Optional:** `VOUCHER_PRICE_CENTS` (`6000`), `TAX_MODE` (`kleinunternehmer` oder `ust_19`), `TAX_NUMBER`
