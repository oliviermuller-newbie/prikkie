# Overlap

Plan een moment met een groep, zonder in hun agenda te kijken.

1. Typ in één zin wat je wilt plannen. Overlap stelt de opzet voor (type, doel, duur, agenda) en kiest momenten waarop jij vrij bent.
2. Je deelt **één link** via WhatsApp, mail of waar je maar wilt. Niemand heeft een account nodig.
3. Iedereen tikt per moment **Kan** of **Kan niet**. Tikt iemand "Kan niet", dan **valt dat moment meteen af voor iedereen**. Je ziet live wat er nog in de race is.
4. Kan iedereen op een moment, dan prikt Overlap het vanzelf. Met je Google Agenda gekoppeld gaan de uitnodigingen ook automatisch de deur uit.
5. Valt alles af? Dan voeg je met één tik nieuwe momenten toe, en die verschijnen direct op dezelfde link.

## Online zetten (één klik)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/oliviermuller-newbie/prikkie)

De knop maakt een gratis Cloudflare-account (of logt je in) en zet de app plus de database klaar. Daarna vraagt hij om:

- `ANTHROPIC_API_KEY`: optioneel, voor de AI-meetingopzet (console.anthropic.com)

De database maakt zichzelf aan bij het eerste bezoek. Accounts maak je in de app zelf aan: met e-mail en wachtwoord, of met Google. Een eigen domein koppel je in Cloudflare onder Workers → prikkie → Domains.

### Optioneel: Google Agenda

1. Maak in Google Cloud Console een OAuth-client van het type "Web application" en zet de Google Calendar API aan.
2. Redirect-URI: `https://<jouw-adres>/auth/google/callback`. Dezelfde client regelt inloggen met Google én de agendakoppeling.
3. Zet `GOOGLE_CLIENT_ID` en `GOOGLE_CLIENT_SECRET` als secrets in Cloudflare.
4. Koppel je agenda in Overlap via Instellingen.

Daarna kijkt Overlap naar je echte vrije plekken en verstuurt hij de uitnodigingen. Zonder koppeling gebruikt Overlap je werktijden, en zet iedereen het moment zelf in zijn agenda via de knop op de link.

### Optioneel: e-mail

Zet `RESEND_API_KEY` en `MAIL_FROM` om seintjes en herinneringen te mailen.

## Lokaal

```bash
npm install
cp .dev.vars.example .dev.vars   # vul een wachtwoord in
npm run dev                      # http://localhost:8787
npm run demo                     # dist/prikkie-demo.html, draait helemaal in de browser
```

Code: `src/worker.js` (API), `src/slots.js` (momenten kiezen en afvallen), `src/integrations.js` (Google, Claude, mail), `public/index.html` (de app).
