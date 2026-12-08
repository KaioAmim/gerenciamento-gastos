# Finora

Aplicação pessoal de finanças com React, gráficos interativos, Supabase Auth, dados sincronizados no Postgres do Supabase e conexão Open Finance via Pluggy Connect.

## Configurar e executar

1. Instale Node.js 22.5 ou superior e execute `npm install`.
2. Crie um projeto no [Supabase](https://supabase.com/dashboard), copie a Project URL e a chave publishable (ou anon) para `VITE_SUPABASE_URL` e `VITE_SUPABASE_ANON_KEY` no `.env`.
3. No SQL Editor do Supabase, execute `supabase/migrations/202611300001_finora_user_data.sql`. A tabela habilita RLS e permite que cada usuário acesse apenas sua própria linha.
4. Em **Authentication → URL Configuration**, configure a URL local e os domínios de produção permitidos para redirecionamento de confirmação de e-mail.
5. Em um terminal, execute `npm run server`; em outro, `npm run dev` e abra o endereço informado pelo Vite.

## Publicar no Vercel

O projeto mantém o frontend Vite no Vercel e executa o Express como uma Vercel Function em `api/handler.js`; o rewrite em `vercel.json` encaminha todas as rotas `/api/*`, inclusive caminhos aninhados, para essa Function no mesmo domínio. Mantenha o preset Vite, o comando de build `npm run build` e a pasta de saída `dist`. A API reconhece automaticamente as origens dos deploys e o domínio de produção do Vercel; para domínio próprio, defina `APP_ORIGIN` com a URL completa, por exemplo `https://finora.seudominio.com`. Faça commit e push das alterações para disparar um novo deploy.

As variáveis `VITE_SUPABASE_URL` e `VITE_SUPABASE_ANON_KEY` alimentam o frontend. Para o backend, configure `PLUGGY_CLIENT_ID` e `PLUGGY_CLIENT_SECRET` se usar Open Finance. Ao abrir o app, o sistema solicita uma sincronização ao banco (no máximo uma solicitação por conexão a cada hora) e consulta dados atualizados a cada 15 minutos enquanto o app está aberto. A instituição e a Pluggy podem levar um tempo para concluir a atualização. Para sincronização enquanto o app está fechado, a Pluggy precisa habilitar o auto-sync para a aplicação. Para lembretes push agendados, configure também `SUPABASE_SERVICE_ROLE_KEY`, `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` e `CRON_SECRET`. `CRON_SECRET` deve ser um segredo aleatório forte; não use a senha do e-mail. O Vercel chama a tarefa de lembretes uma vez ao dia, às 12:00 UTC (9:00 em São Paulo). Sem essas credenciais de push, a API e o restante do app continuam funcionando, mas os lembretes não são enviados. Não configure `REDIS_URL=redis://localhost:6379` no Vercel; Redis é opcional e o cache local da Function é usado quando não há Redis.

## Confirmação de cadastro por e-mail

Deixe a confirmação de e-mail habilitada em **Authentication → Providers → Email**. Em **Authentication → Email Templates → Confirm signup**, use o assunto `Confirme seu e-mail para acessar o Finora` e cole o HTML de `supabase/templates/confirm-signup.html` no campo do corpo. O link `{{ .ConfirmationURL }}` é preenchido pelo Supabase e retorna ao domínio enviado pelo app.

O cadastro envia a confirmação automaticamente. A tela informa o endereço de destino e oferece **Reenviar e-mail de confirmação**. O provedor SMTP padrão do Supabase é limitado a testes e só envia para integrantes da organização, com limite de 2 e-mails por hora. Para entregar mensagens aos usuários finais e usar remetente `Finora`, configure SMTP próprio em **Authentication → SMTP Settings**, com um domínio verificado, e defina o nome do remetente como `Finora`.


#### SMTP pelo Brevo

No Supabase, use o host `smtp-relay.brevo.com` e a porta `587`. O usuário é o valor **SMTP login** exibido em Brevo → **SMTP & API**; a senha é uma **SMTP key**, não a senha da conta Brevo nem uma API key. O endereço do remetente deve ser um sender verificado no Brevo.

`system.finora@gmail.com` é um endereço de domínio gratuito. O Brevo não permite autenticar `gmail.com` como domínio de envio; para melhor entrega, use um endereço de um domínio que você controla e autentique esse domínio no Brevo (DKIM/SPF/DMARC). Você pode manter o Gmail como endereço de resposta, se necessário. Veja também os registros em Supabase **Auth Logs** e Brevo **Transactional logs**: o primeiro mostra falhas ao passar o e-mail ao SMTP; o segundo mostra rejeições, bloqueios e entregas pelo provedor.

A mensagem de segurança que pede para esperar 15 segundos é um limite de solicitações do Auth. Aguarde o tempo indicado antes de reenviar; ela não confirma que o SMTP enviou ou entregou a mensagem.

Em **Authentication → Email Templates → Reset password**, use o assunto `Redefina sua senha do Finora` e cole o HTML de `supabase/templates/reset-password.html`. Em **Authentication → Sign In / Providers → Email**, defina **Email OTP expiration** como `1800` segundos para que o link expire em 30 minutos. Essa validade é compartilhada pelos links de autenticação por e-mail, incluindo confirmação de cadastro, recuperação e troca de e-mail; confira esse impacto antes de alterar o valor em outro ambiente.

O cadastro e o login são geridos pelo Supabase Auth. A API verifica o token da sessão e usa o mesmo token nas consultas ao Postgres, então as políticas de RLS também limitam o acesso no banco. O app escuta mudanças da própria linha do usuário via Supabase Realtime para atualizar os outros dispositivos conectados. A chave publishable/anon pode estar no frontend; `SUPABASE_SERVICE_ROLE_KEY` nunca deve ter prefixo `VITE_` e só é usada pelo backend para a migração antiga e os lembretes push agendados.

## Rodar app e API em um só Docker

Com Docker Desktop instalado e aberto, deixe `VITE_SUPABASE_URL` e `VITE_SUPABASE_ANON_KEY` preenchidos no `.env` e execute na pasta do projeto:

```powershell
docker compose up --build -d
```

Abra `http://localhost:3001`. O container serve o frontend e a API no mesmo endereço; o Vite não precisa rodar nesse modo. Para acompanhar a inicialização, use `docker compose logs -f finora`; para parar, `docker compose down`.

O Compose inicia um Redis privado na rede interna para cache compartilhado por 30 segundos. Se executar apenas a API fora do Compose, configure `REDIS_URL`; quando Redis estiver indisponível, o servidor mantém cache em memória por processo.

Se você ainda tiver dados antigos em `server/data.json`, migre-os para a conta Supabase antes de iniciar o container: o `.dockerignore` exclui esse arquivo da imagem para não embutir dados financeiros pessoais no build.

## Migrar os dados locais existentes

Depois de criar e confirmar sua conta no Supabase, copie `server/data.json` para uma conta específica, sem sobrescrever dados existentes:

1. Defina `SUPABASE_SERVICE_ROLE_KEY` no `.env` apenas para uso local do script e `LEGACY_OWNER_EMAIL` com o e-mail da conta que receberá os dados.
2. Execute `npm run migrate:legacy` uma única vez. O script para se a conta já possuir uma linha de dados e mantém o arquivo local original.
3. Remova `LEGACY_OWNER_EMAIL` e `SUPABASE_SERVICE_ROLE_KEY` do `.env` se não for usar os lembretes push agendados. Se mantiver a chave para push, guarde-a somente no backend.

## Open Finance

1. Crie uma aplicação no [Dashboard Pluggy](https://dashboard.pluggy.ai/) e permita o domínio do app no Pluggy Connect.
2. Preencha `PLUGGY_CLIENT_ID` e `PLUGGY_CLIENT_SECRET` no `.env`; as chaves VAPID de push também ficam apenas no backend.
3. Reinicie `npm run server` e use **Conectar instituição** na aplicação. A autorização bancária ocorre no fluxo do Connect; senhas bancárias não são coletadas pelo Finora.

As credenciais Pluggy são usadas somente pelo backend para emitir um token Connect de escopo limitado. Sem credenciais, a interface continua disponível e o app informa que o serviço não está configurado.

## Recursos

- **Regras e conciliação:** regras para classificar estabelecimentos e alertas de possíveis duplicidades entre lançamentos manuais e transações importadas.
- **Patrimônio:** saldos, faturas abertas de cartões, investimentos e dívidas reportados pelas instituições conectadas.
- **Relatórios:** comparação com o mês anterior, tendência de doze meses, exportação Excel e PDF pelo diálogo de impressão.
- **Lembretes:** avisos três dias antes e no vencimento. Configure chaves VAPID com `npm run setup:push`. Para envio agendado pelo servidor, defina `SUPABASE_SERVICE_ROLE_KEY` somente no ambiente do backend.
- **Limite de requisições:** a API aceita até 300 solicitações por IP a cada 15 minutos; operações de escrita do Open Finance têm limite adicional de 20 por IP a cada 10 minutos. Os cabeçalhos de limite acompanham as respostas. Supabase Auth também aplica limites aos endpoints de autenticação. Ajuste `TRUST_PROXY` para a quantidade de proxies confiáveis ao hospedar atrás de um proxy reverso.

## Sincronização entre dispositivos

Use a mesma conta Supabase em todos os dispositivos. Eles devem acessar a mesma publicação do Finora conectada ao mesmo projeto Supabase. Publique frontend e API em HTTPS e configure o endereço de redirecionamento de autenticação no Supabase. Os dados ficam no Postgres gerenciado pelo Supabase; cada usuário só acessa os próprios dados via RLS.

Para gerar a versão web de produção, execute `npm run build`; depois, `npm run server` publica `dist` e a API. Configure as variáveis `VITE_SUPABASE_URL` e `VITE_SUPABASE_ANON_KEY` antes de compilar.
