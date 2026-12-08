export type Release = { version: string; date: string; title: string; changes: string[] };

/**
 * What changed in each version, newest first. Every delivery raises the version in package.json
 * and adds its entry here, in words the people using the panel understand. A test keeps both in step.
 */
export const releases: Release[] = [
  {
    version: '0.13.1',
    date: '2026-12-07',
    title: 'Caixa de marcar dos orçamentos',
    changes: [
      'A caixa para marcar orçamentos tem novo desenho, alinhada ao número e com mais espaço, na lista e no painel de escolha da ordem.',
    ],
  },
  {
    version: '0.13.0',
    date: '2026-12-07',
    title: 'Vários orçamentos numa ordem e filtros com várias escolhas',
    changes: [
      'Uma ordem de produção pode juntar vários orçamentos, em rascunho ou enviados. Na nova ordem, o bloco Orçamentos traz os itens com o desconto de cada orçamento já no preço, além das placas, despesas e insumos extras. Ao criar a ordem, os orçamentos ficam aprovados.',
      'Um produto que aparece em mais de um orçamento vira uma linha só, ao preço médio que mantém o total. Se dois orçamentos usam marcas diferentes para a mesma cor, o formulário avisa qual ficou.',
      'Na lista de orçamentos, marque vários e use Criar ordem. A marcação continua ao trocar de página. Trazer orçamentos para a ordem exige poder aprovar orçamentos.',
      'Os filtros de situação, impressora, produto, fornecedor, tipo, movimento, usuário e ação aceitam várias escolhas, como Planejada e Em impressão juntas.',
      'As ordens de produção abrem mostrando as planejadas e as em impressão. Limpar volta a esse filtro. Para ver todas, escolha Todas na situação.',
      'Limpar agora mostra nos campos os filtros para onde a tela voltou, e o campo de período não quebra mais quando está vazio.',
    ],
  },
  {
    version: '0.12.0',
    date: '2026-12-02',
    title: 'Placas em grupos, insumos extras e filtros guardados',
    changes: [
      'Ordens e orçamentos podem imprimir as placas em grupos, cada um com sua impressora, tempo e início. O formulário mostra só o resumo, e o botão Agendar placas abre um painel com um calendário por grupo.',
      'Na aprovação do orçamento, escolha o início de cada grupo. Na lista de ordens, Iniciar grupo e Terminar grupo liberam cada impressora. Os insumos ficam reservados desde o primeiro grupo, e o último grupo termina junto com a conclusão da ordem.',
      'A agenda marca as ordens com uma bolinha cheia e os orçamentos abertos com uma bolinha vazada. A previsão de orçamento não reserva a impressora nem bloqueia horários.',
      'O orçamento aceita insumos extras, como um saquinho que não está na ficha técnica. O custo pode ser dividido pelo valor dos produtos, em partes iguais ou entrar só no total. O cliente não vê os extras, e eles viram consumo da ordem na aprovação.',
      'A ordem de produção também aceita insumos extras. Um extra igual a um insumo da ficha soma na mesma linha.',
      'No orçamento e na ordem, as cores ficam no bloco de cada produto, e as marcas são escolhidas num painel. Uma cor usada em vários produtos tem uma só marca, e o painel avisa.',
      'O botão ? ao lado da margem explica a conta com os números do produto.',
      'Os filtros de data agora usam dois calendários, De e Até, com atalhos de período.',
      'Filtros, buscas, ordem, página e abas ficam no endereço da tela, então continuam depois de recarregar a página.',
      'Os painéis só fecham pelos botões. Clicar fora ou apertar Esc não descarta mais o que foi digitado.',
    ],
  },
  {
    version: '0.11.0',
    date: '2026-11-30',
    title: 'Marcas, agenda e formulários em blocos',
    changes: [
      'No orçamento e na nova ordem, cada cor da ficha já vem com a marca de mais saldo livre, e você pode trocá-la. No orçamento, a marca define o custo e vai para a ordem na aprovação. O PDF do cliente mostra só a cor.',
      'A escolha de marca vale para filamentos que estão na ficha como insumo por cor. Se faltar saldo, quem vê o Estoque recebe um aviso e ainda pode salvar, mas a impressão só começa com saldo.',
      'Na nova ordem, cada cor usa uma só marca. Para dividir entre marcas, edite a ordem planejada. Orçamentos antigos continuam com a média das marcas até serem editados e salvos.',
      'O orçamento mostra os horários ocupados da impressora e pode guardar um início previsto. Ele não reserva a máquina nem aparece para o cliente. O horário é conferido de novo na aprovação.',
      'Os formulários de orçamento, ordem, produto, kit, compra e empresa agora têm blocos por assunto. Os blocos que podem ser recolhidos mostram um resumo e se abrem se um campo precisar de correção.',
      'O PDF do orçamento separa produtos, detalhes, entrega e valores. Nomes longos não cobrem mais os preços.',
      'Novo campo Pagamento e observações em Cadastros › Comercial › Empresa, que sai abaixo do valor total. Se a chave Pix estiver no Rodapé, passe-a para esse campo e apague a do Rodapé, para ela não sair duas vezes.',
      'O PDF da ordem tem duas opções: a Ficha de produção, sem valores e com espaço para anotações, e o Relatório completo. A ficha inclui a observação da ordem, então não escreva valores nela.',
      'Nos PDFs, blocos curtos não são mais divididos entre páginas. No celular, a barra do topo não passa mais da largura da tela.',
    ],
  },
  {
    version: '0.10.0',
    date: '2026-11-26',
    title: 'Filamento por cor',
    changes: [
      'A ficha técnica aceita insumo por cor: em vez de um filamento exato, escolha o tipo, o grupo (material) e a cor, e qualquer marca ativa com esses três dados serve.',
      'Uma marca nova comprada depois já entra na cor, sem editar a ficha. Num filamento colorido, o botão Aceitar qualquer marca troca a linha exata pela cor.',
      'O preço do produto, a estimativa do catálogo e o orçamento usam a média das marcas da cor, ponderada pelo saldo de cada uma.',
      'Ao criar a ordem ou aprovar um orçamento, cada cor recebe a marca com mais saldo livre, completando com a próxima se faltar.',
      'Na ordem planejada, o bloco Insumos por cor permite trocar a marca ou dividir a cor entre marcas. A baixa e o custo seguem a marca realmente usada.',
      'Um tipo usado em fichas por cor não pode ser excluído nem perder a marcação de insumo ou de fabricado.',
    ],
  },
  {
    version: '0.9.0',
    date: '2026-11-26',
    title: 'Orçamentos',
    changes: [
      'Novo menu Orçamentos, com busca por cliente, título, produto ou número e filtros por situação e período.',
      'O orçamento reúne cliente, título, descrição, detalhes livres (como tamanho e cores), produtos, tempo, placas, prazo de entrega, validade, despesas, desconto e forma de pagamento.',
      'A validade vem sugerida pelo cadastro da empresa, e o preço de cada produto parte do cadastro e pode ser ajustado.',
      'O PDF para o cliente traz o logo e o rodapé da empresa, a imagem do produto, a tabela do pedido e o valor total em destaque. Ele nunca mostra custos, insumos, margem nem a observação interna.',
      'Situações: Rascunho, Enviado, Aprovado e Recusado. Rascunho e Enviado podem ser editados, e só o Recusado pode ser excluído.',
      'Aprovar pede o dia e o horário na agenda da impressora e cria a ordem de produção planejada com os mesmos itens, preços, desconto e despesas. Para aprovar é preciso também operar a Produção.',
      'Quem vê o Estoque enxerga o custo estimado, o preço sugerido e a margem real de cada orçamento.',
      'Nova permissão Orçamentos nos perfis de acesso. Impressoras, formas de pagamento e produtos usados em orçamentos não podem ser excluídos.',
    ],
  },
  {
    version: '0.8.0',
    date: '2026-11-25',
    title: 'Cadastro da empresa',
    changes: [
      'Nova aba Empresa em Cadastros › Comercial, com nome, slogan, contato, rodapé, logo e a validade padrão dos orçamentos.',
      'O logo aceita JPG, PNG ou WebP e só é enviado ao clicar em Salvar, junto com os outros dados.',
      'O botão Prévia do PDF mostra um orçamento de exemplo com o cabeçalho, o valor total em destaque e o rodapé da empresa.',
      'Esses dados vão para o cabeçalho e o rodapé dos orçamentos, que chegam na próxima versão.',
      'A auditoria registra cada alteração dos dados da empresa, inclusive a troca do logo.',
    ],
  },
  {
    version: '0.7.0',
    date: '2026-11-25',
    title: 'Produto salvo de uma vez',
    changes: [
      'O cadastro do produto virou um formulário só, com as seções Dados, Imagem e arquivos, Ficha técnica e Formação de preço.',
      'Imagem e arquivos podem ser escolhidos já no cadastro de um produto novo. Eles são enviados ao clicar em Salvar, junto com o resto.',
      'Um único Salvar grava os dados, a imagem, os arquivos, a ficha técnica e o preço. Se algo der errado, nada é gravado pela metade.',
      'A formação de preço de um produto novo já mostra o preço sugerido pela ficha técnica que está sendo montada.',
      'A auditoria registra o cadastro ou a alteração do produto num único evento, com imagem, arquivos, ficha e preço.',
    ],
  },
  {
    version: '0.6.0',
    date: '2026-11-25',
    title: 'Formação de preço',
    changes: [
      'A ficha técnica ganhou o tempo de impressão por peça e a impressora padrão, e mostra o custo da máquina e da energia.',
      'Ao criar uma ordem de produção sem tempo informado, o painel sugere o tempo pela soma das fichas técnicas.',
      'O antigo bloco Estoque e venda do produto virou Formação de preço: mostra insumos, máquina ou custo médio, os custos vinculados, a margem e o preço sugerido.',
      'Os custos cadastrados podem ser vinculados ao produto. Mudar um custo no cadastro atualiza o preço sugerido de todos os produtos que o usam.',
      'O painel avisa quando a margem somada aos custos sobre a venda chega a 100%, porque nenhum preço cobriria isso.',
      'Na compra, cada item mostra o custo unitário e o preço sugerido, e quem opera o estoque pode atualizar o preço de venda ao lançar.',
      'Uma impressora padrão de ficha técnica e um custo vinculado a produtos não podem ser excluídos, apenas inativados.',
      'A planilha de carga inicial ganhou as colunas Tempo por peça, Impressora e Custos vinculados.',
    ],
  },
  {
    version: '0.5.0',
    date: '2026-11-25',
    title: 'Cadastro de custos',
    changes: [
      'Cadastros › Comercial ganhou a aba Custos, para guardar custos como embalagem, frete e impostos.',
      'Cada custo pode ser um valor fixo ou um percentual, e o percentual pode valer sobre o custo ou sobre o preço de venda.',
      'Na compra, os custos adicionais podem ser escolhidos da lista. O título, o tipo e o valor são preenchidos e podem ser ajustados.',
      'A compra guarda os valores do dia, então mudar um custo cadastrado não altera compras já lançadas.',
      'Um custo já usado em compras não pode ser excluído, apenas inativado.',
      'A planilha de carga inicial ganhou a aba Custos.',
    ],
  },
  {
    version: '0.4.1',
    date: '2026-11-25',
    title: 'Cadastros organizados em abas',
    changes: [
      'O menu Cadastros agora tem três páginas: Produtos, Classificação e Comercial.',
      'Produtos reúne produtos, kits, tipos, famílias e unidades de medida em abas.',
      'Classificação reúne grupos, marcas, cores e departamentos, e Comercial reúne fornecedores e formas de pagamento.',
      'Cada aba tem seu próprio endereço, e os links antigos continuam abrindo a tela certa.',
    ],
  },
  {
    version: '0.4.0',
    date: '2026-11-24',
    title: 'Busca, filtros e PDF das ordens de produção',
    changes: [
      'Busque ordens pelo nome do produto, pelo SKU ou pelo número da ordem.',
      'Filtre a lista por situação, impressora e período de início.',
      'Cada ordem gera um PDF completo, que pode ser visto no app, baixado ou compartilhado.',
      'A coluna de produtos mostra um resumo e abre os detalhes de cada item na própria lista.',
      'Os botões das ordens foram reorganizados para computador, tablet e celular.',
    ],
  },
  {
    version: '0.3.1',
    date: '2026-11-24',
    title: 'Agenda do dia na ordem de produção',
    changes: [
      'Ao escolher o dia, a ordem mostra os horários em que a impressora já está ocupada.',
      'O início pode ser qualquer minuto, inclusive em dias passados, para lançar uma ordem esquecida.',
      'Se o horário colidir com outra ordem, a tela avisa e destaca a ordem que está bloqueando.',
    ],
  },
  {
    version: '0.3.0',
    date: '2026-11-24',
    title: 'Agenda das ordens de produção',
    changes: [
      'As ordens de produção agora aparecem da data de início mais recente para a mais antiga.',
      'Ao criar ou editar uma ordem, escolha o início em um calendário que mostra só os horários livres da impressora.',
      'O sistema não deixa marcar duas impressões no mesmo horário na mesma impressora.',
    ],
  },
  {
    version: '0.2.0',
    date: '2026-11-22',
    title: 'Compras, arquivos e ordem de produção comercial',
    changes: [
      'Produtos agora têm imagem, mostrada na lista do catálogo.',
      'Novo aviso de versões, com o que mudou em cada atualização.',
      'Todas as tabelas ordenam pelas colunas, e os campos de seleção têm busca.',
      'O cadastro do produto reúne dimensões, URL de compra, estoque mínimo, margem e preço sugerido.',
      'Produtos aceitam arquivos anexados, incluídos no backup diário.',
      'Compras com vários itens, fornecedor, data, custos adicionais, rateio e estorno.',
      'Documentos de compra ganharam anexos e uma página de busca com filtros.',
      'Ordens de produção têm preço, desconto, forma de pagamento, despesas e filamento substituto.',
      'Ordens planejadas podem ser editadas, e as concluídas aceitam correção técnica auditada.',
    ],
  },
];

export const currentVersion = releases[0].version;
