# Bracket Upper/Lower — Torneio 2v2 CS2

Bracket com sincronização: quem edita (vencedor, placar, embaralhar) atualiza
pra todo mundo que abrir o link. Estado salvo no Upstash Redis via `/api/state`.

## Deploy no Vercel

1. Suba esta pasta pro Vercel: importe o repositório no painel do Vercel
   ou rode `vercel deploy` dentro da pasta. Sem build — é HTML estático +
   função serverless, não precisa configurar nada.
2. No projeto no Vercel: **Storage → Marketplace → Upstash Redis** (plano
   grátis) e conecte ao projeto. Isso cria as variáveis de ambiente do banco
   automaticamente.
3. **Recomendado:** em **Settings → Environment Variables**, crie
   `ADMIN_PIN` com um PIN só seu. Com ele, só quem digitar o PIN consegue
   editar; o resto da galera só visualiza. Sem `ADMIN_PIN`, qualquer visitante
   pode editar.
4. Faça **redeploy** (Deployments → ⋯ → Redeploy) pra valer o banco e o PIN.

Pronto: manda o link do projeto pro grupo. O pontinho verde "sincronizado"
no topo indica que o banco está conectado; cinza "local" = banco ainda não
conectado (a página funciona, mas só no teu navegador).
