# BloomieVacation u Claudeu (MCP)

BloomieVacation ima MCP server na `https://<adresa-aplikacije>/api/mcp`. Kad ga spojiš, možeš Claudea pitati
stvari poput:

- „Koliko mi je ostalo godišnjeg?“
- „Ko je iz tima na odmoru sljedeće sedmice?“
- „Prijavi mi godišnji od 4. do 8. avgusta.“ (Claude prvo pokaže broj radnih dana i preklapanje s timom, pa
  tek na tvoju potvrdu šalje zahtjev)
- „Koji zahtjevi čekaju moje odobrenje?“ i „Odobri Aninom zahtjevu.“ (samo za leadove i admine projekta)

Claude radi **kao ti**, s tvojim pravima u aplikaciji: zaposlenik vidi i radi isto što i u web aplikaciji,
lead može odobravati, admin može slati pozivnice.

## Najlakše: connector u claude.ai / Claude Desktop (prijava, bez tokena)

1. U claude.ai ili Claude Desktop otvori **Settings → Connectors → Add custom connector**.
2. Naziv: `BloomieVacation`, URL: `https://<adresa-aplikacije>/api/mcp`. Ostala polja (OAuth Client ID /
   Secret) ostavi prazna.
3. Klikni **Connect**: otvori se BloomieVacation. Prijavi se svojim nalogom (ako već nisi) i klikni
   **Allow**.

Gotovo: ne treba Node.js, `mcp-remote` ni token. Connector se spaja preko interneta, pa radi i iza
kancelarijskog firewalla. Prijava traje dok god koristiš connector (bez korištenja ističe nakon 30 dana).
Odspajanje: u postavkama connectora u Claudeu, ili na svom profilu u BloomieVacation (**Claude (MCP)
access → Connected apps → Disconnect**), što odmah poništava sve tokene te prijave.

Za Claude Code i dalje je najjednostavniji lični token (ispod).

## 1. Napravi token

1. Otvori BloomieVacation → **Profile** → **Claude (MCP) access**.
2. Upiši naziv (npr. „Claude na laptopu“), izaberi rok trajanja i klikni **Create token**.
3. Kopiraj token odmah: prikazuje se **samo jednom**. Ispod tokena su gotove komande za Claude Code i
   Claude Desktop s već upisanim tokenom.

Token je kao lozinka: ne šalji ga u chat, ne commitaj ga u repo. Ako procuri, klikni **Revoke**.

## 2a. Claude Code

U terminalu:

```bash
claude mcp add --scope user --transport http bloomievacation https://<adresa-aplikacije>/api/mcp --header "Authorization: Bearer <token>"
```

Provjera: pokreni `claude` i upiši `/mcp`; `bloomievacation` treba biti „connected“.

## 2b. Claude Desktop

Treba Node.js 18 ili noviji. Otvori Claude Desktop → Settings → Developer → **Edit Config** i u
`claude_desktop_config.json` dodaj (ili spoji s postojećim `mcpServers`):

```json
{
  "mcpServers": {
    "bloomievacation": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://<adresa-aplikacije>/api/mcp", "--header", "Authorization:${BLOOMIE_AUTH}"],
      "env": { "BLOOMIE_AUTH": "Bearer <token>" }
    }
  }
}
```

Restartuj Claude Desktop.

> Ovaj način (`mcp-remote` + token) treba samo ako ne možeš dodati connector (vidi gore).

## Šta Claude može

| Ko | Alati |
| --- | --- |
| Svi | profil, notifikacije, moji projekti, balans, moji zahtjevi, praznici, carry-over, ko je odsutan (danas / ove sedmice / u periodu), preklapanje s timom, pregled i slanje zahtjeva, otkazivanje svog zahtjeva, vjerski praznici, carry-over odluka |
| Lead / admin projekta | zahtjevi koji čekaju odobrenje, odobri / odbij |
| Admin projekta | pozivnice, pretraga korisnika, slanje pozivnice |
| System admin | Jira sprintovi i analitika |

Akcije koje nešto mijenjaju (slanje, odobravanje, otkazivanje, pozivnice) Claude ne izvršava bez tvoje
potvrde: klijent te pita prije svakog takvog poziva.

## Za administratore aplikacije

- Migracija `supabase/migrations/035_api_tokens.sql` mora biti pokrenuta u Supabase (tabela `api_tokens`).
- U bazi se čuva samo SHA-256 hash tokena; token se ne može naknadno pročitati.
- Endpoint: `POST /api/mcp` (Streamable HTTP, JSON odgovori, bez sesija). `GET` vraća 405.
- Svaki poziv ponovo provjerava ulogu korisnika, pa promjena uloge važi odmah. Opozvan ili istekao token
  dobija 401.
- Kod: `src/lib/mcp/` (katalog alata, protokol, tokeni) i `src/app/api/mcp/route.ts`.

### OAuth (connectori)

- Migracije `supabase/migrations/036_oauth.sql` (tabele `oauth_clients`, `oauth_grants`,
  `oauth_authorization_codes`, `oauth_tokens`) i `037_oauth_hardening.sql` (rate limit i čišćenje) moraju biti
  pokrenute; 037 prije deploya koda koji je koristi. I ovdje se čuvaju samo SHA-256 hashevi tajni, kodova i
  tokena.
- Prati MCP authorization specifikaciju (revizija 2026-07-28): aplikacija je i resource server i
  authorization server.
  - Discovery: `/.well-known/oauth-protected-resource/api/mcp` (RFC 9728) i
    `/.well-known/oauth-authorization-server` (RFC 8414). 401 sa `/api/mcp` vraća
    `WWW-Authenticate: Bearer … resource_metadata="…"`.
  - Registracija klijenta: `POST /api/oauth/register` (RFC 7591, dynamic client registration).
  - Prijava i saglasnost: `GET /oauth/authorize` koristi postojeću Supabase prijavu; odluka ide na
    `POST /api/oauth/authorize`. Samo authorization code + PKCE S256, odgovor nosi `iss` (RFC 9207).
  - Tokeni: `POST /api/oauth/token` (`authorization_code`, `refresh_token`) i `POST /api/oauth/revoke`.
- Access token (`bvo_…`) traje 1 sat i vezan je za `https://<host>/api/mcp` (RFC 8707). Token izdat na
  jednoj adresi ne važi na drugoj (npr. preview deploy).
- Refresh token (`bvr_…`) traje 30 dana. Rotira se pri svakoj upotrebi; ponovna upotreba starog refresh
  tokena opoziva cijelu prijavu.
- OAuth token daje isti user id kao `bv_` token, pa su alati i dozvole identični. `bv_` tokeni rade kao i
  prije.
- Redirect URI: `https` bilo gdje (claude.ai koristi `https://claude.ai/api/mcp/auth_callback`), `http`
  samo za localhost, i custom sheme nativnih aplikacija (bez `javascript:`, `data:`, `file:` i sl.). URI u
  zahtjevu mora se tačno poklapati s registrovanim.
- Registracija je otvorena, pa je ograničena po adresi: najviše 30 novih klijenata na sat
  (`REGISTRATION_RATE_LIMIT` u `src/lib/oauth/config.ts`). Preko toga `429` s
  `{"error":"temporarily_unavailable",…}` i `Retry-After`. Broje se redovi u `oauth_clients` s istim hashom
  adrese (`registration_ip_hash`; IPv6 po /64); hash se briše nakon jednog dana.
- Čišćenje: `POST /api/cron/oauth-cleanup` (i `GET`, za Vercel Cron) s `Authorization: Bearer $CRON_SECRET`,
  jednom dnevno, kao ostali cron poslovi. Briše kodove istekle prije više od dana, tokene istekle ili opozvane
  prije više od 7 dana (rotirani refresh tokeni ostaju do isteka, jer služe za otkrivanje ponovne upotrebe) i
  klijente starije od 30 dana koji nikad nisu dobili saglasnost. Vraća broj obrisanih redova.
- Profil: `GET /api/connected-apps` (aktivne prijave korisnika: naziv klijenta, kada je spojen, kada je
  zadnji put korišten) i `DELETE /api/connected-apps/<id>` (opoziva prijavu i sve njene tokene). Obje rute
  traže sesiju, kao `/api/api-tokens`. „Zadnji put korišten“ se ažurira pri spajanju i pri svakom refreshu,
  dakle s tačnošću od oko sat vremena.
