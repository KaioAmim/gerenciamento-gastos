# Finora · melhorias e pendências

## Implementado neste trabalho

- Navegação por mês corrigida e gráfico de fluxo com visões diária do mês, 6 meses e 12 meses.
- Tags bancárias com marcas, saldos por instituição e filtro dos indicadores, gráficos e extrato pelo banco selecionado.
- Extrato com categorização, edição de entradas e saídas e exclusão de lançamentos manuais.
- Área de faturas, investimentos, patrimônio e sincronização Open Finance via Pluggy.
- Categorias, orçamento, metas, calendário de contas, lembretes e relatórios exportáveis.
- Backend React, autenticação Supabase, isolamento de dados por usuário e configuração Docker.
- Cache por usuário com TTL de 30 segundos, gravação no cache após persistência e cache local de sessões para reduzir validações repetidas.
- Endpoint único de bootstrap e debounce do Supabase Realtime para reduzir chamadas simultâneas ao iniciar ou atualizar a interface.
- Redis configurado como cache compartilhado opcional no Docker Compose; o cache local continua disponível se o Redis estiver fora do ar.

## Pendências conhecidas

- Confirmar em ambiente Docker que o serviço Redis permanece saudável durante reinícios da API. Sem Redis disponível, o servidor continua com cache local por processo.
- Validar os campos e a paginação de transações, investimentos, empréstimos e cartões para cada conector bancário da Pluggy.
- Melhorar a conciliação para permitir confirmar uma duplicidade sem excluir um lançamento.
- Proteger operações concorrentes de gravação do documento financeiro por usuário para evitar sobrescrita em duas abas/dispositivos simultâneos.
- Adicionar testes automatizados para autenticação, persistência, filtros de banco, edição de lançamentos e sincronização.
- Definir política operacional de backups, retenção e exclusão de dados, além de monitoramento para produção.

## Limitações e riscos conhecidos

- Saldos, investimentos, faturas e empréstimos dependem do que cada instituição autoriza e retorna pela Pluggy.
- O cache de memória é por instância; para múltiplas réplicas, configure Redis em todas elas.
- O cache expira em até 30 segundos; atualizações realizadas fora desta API podem aparecer após a expiração ou atualização em tempo real.
- O build atual sinaliza que o bundle JavaScript principal ultrapassa 500 kB; separar módulos pode reduzir o carregamento inicial.

## Antes de publicar para outros usuários

- Revisar controles de acesso, RLS, domínio HTTPS, CORS, rate limits e gestão segura dos segredos.
- Configurar SMTP confiável para confirmação de cadastro e política de recuperação de conta.
- Executar a suíte automatizada e validar o fluxo de conexão/sincronização em ambiente de homologação.
- Configurar Redis autenticado e monitorado quando a API for executada fora de uma rede Docker isolada.
