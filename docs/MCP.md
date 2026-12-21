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

> claude.ai u browseru (Custom connectors) traži OAuth prijavu, a ovaj server za sada koristi lične tokene,
> pa tamo ne radi. Claude Code i Claude Desktop rade.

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
