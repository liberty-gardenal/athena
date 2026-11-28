<a id="readme-top"></a>

<br />
<div align="center">
  <a href="https://github.com/liberty-gardenal/athena">
    <img src="./docs/brand/athena-app-icon.png" alt="Athena" width="160">
  </a>

  <h1 align="center">Athena</h1>

  <p align="center">
    <b>O espaço de trabalho multiagente para programar.</b>
    <br />
    Claude Code, Codex, Kimi, Grok e seus terminais lado a lado, num app de desktop só.
    <br />
    Criado e mantido por <a href="https://github.com/liberty-gardenal"><b>Felipe Gardenal</b></a>.
  </p>

  <p align="center">
    <a href="#baixar"><b>⬇️ Baixar</b></a>
    ·
    <a href="#instalar">Instalar</a>
    ·
    <a href="https://github.com/liberty-gardenal/athena/issues/new?labels=bug">Relatar um bug</a>
    ·
    <a href="https://github.com/liberty-gardenal/athena/issues/new?labels=enhancement">Sugerir um recurso</a>
    ·
    <a href="./docs/PRIVACY.md">Privacidade</a>
  </p>
</div>

<a id="baixar"></a>

## ⬇️ Baixar

<!-- download:start -->

Versão atual: **1.8.0** — [ver o que mudou e o guia completo](https://github.com/liberty-gardenal/athena/releases/tag/v1.8.0)

| Sistema | Download |
| --- | --- |
| 🪟 **Windows** 10 ou 11 (64 bits) | [**Baixar para Windows** (`.exe`)](https://github.com/liberty-gardenal/athena/releases/download/v1.8.0/Athena_1.8.0_x64-setup.exe) |
| 🍎 **Mac com chip Apple** (M1, M2, M3, M4) | [**Baixar para Mac Apple** (`.dmg`)](https://github.com/liberty-gardenal/athena/releases/download/v1.8.0/Athena_1.8.0_aarch64.dmg) |
| 🍎 **Mac com processador Intel** | [**Baixar para Mac Intel** (`.dmg`)](https://github.com/liberty-gardenal/athena/releases/download/v1.8.0/Athena_1.8.0_x64.dmg) |
| 🐧 **Linux** Ubuntu / Debian | [**Baixar `.deb`**](https://github.com/liberty-gardenal/athena/releases/download/v1.8.0/Athena_1.8.0_amd64.deb) |
| 🐧 **Linux** Fedora | [**Baixar `.rpm`**](https://github.com/liberty-gardenal/athena/releases/download/v1.8.0/Athena-1.8.0-1.x86_64.rpm) |
| 🐧 **Linux** qualquer distribuição | [**Baixar `.AppImage`**](https://github.com/liberty-gardenal/athena/releases/download/v1.8.0/Athena_1.8.0_amd64.AppImage) |

<!-- download:end -->

> [!IMPORTANT]
> **O acesso é por convite.** Para baixar, aceite o convite do repositório (chega por e-mail ou em
> <https://github.com/notifications>) e esteja logado no GitHub com essa conta. Sem isso, os links
> dão "404 – Page not found".

**Não sabe qual Mac você tem?** Menu  → **Sobre Este Mac**. "Chip Apple M…" é o Mac Apple;
"Processador Intel" é o Mac Intel.

<a id="instalar"></a>

## 🧩 Instalar em 3 passos

### 🪟 Windows

1. Abra o arquivo `.exe` baixado.
2. Se aparecer **"O Windows protegeu o computador"**, clique em **Mais informações → Executar assim
   mesmo**. O aviso aparece porque o instalador ainda não tem assinatura digital, não porque tem algo
   errado com ele.
3. Siga o instalador (Avançar → Instalar → Concluir) e abra o **Athena** pelo menu Iniciar.

### 🍎 Mac

1. Abra o `.dmg` baixado e arraste o **Athena** para a pasta **Aplicativos**.
2. Abra o app **Terminal** (⌘ + Espaço, digite "Terminal"), cole este comando e aperte Enter. Ele
   libera o Athena, que ainda não é autenticado pela Apple. Isso só é preciso na primeira vez:

   ```sh
   xattr -dr com.apple.quarantine /Applications/Athena.app
   ```

3. Abra o **Athena** pela pasta Aplicativos.

### 🐧 Linux

- **`.deb`:** `sudo apt install ./Athena_*_amd64.deb`
- **`.rpm`:** `sudo dnf install ./Athena-*.x86_64.rpm`
- **`.AppImage`:** `chmod +x Athena_*_amd64.AppImage` e abra o arquivo.

### Depois de instalar

1. **Entre na sua Conta Athena com o GitHub:** clique no ícone **↻** no topo da janela → **Continuar
   com GitHub** → digite o código no GitHub. É isso que libera as **atualizações automáticas**.
2. **Instale os agentes:** **Preferências → Terminal e agentes** → **Instalar** no Claude Code, no
   Codex ou em outro agente que você usa.
3. **Faça login neles:** **Preferências → Contas dos agentes**.
4. Clique em **Novo projeto** na barra lateral, escolha a pasta do código e abra uma aba do Claude.

O passo a passo detalhado, explicando cada aviso, com uma tabela de problemas comuns, está na
[página da versão](https://github.com/liberty-gardenal/athena/releases/latest).

> [!WARNING]
> **Se o antivírus do Windows apagar o Athena** (`Trojan:Win32/Bearfoos.A!ml`): costuma ser um alarme
> falso. O
> `!ml` quer dizer que foi um palpite automático, e um app que abre terminais confunde esse palpite.
> Para recuperar: **Segurança do Windows → Proteção contra vírus e ameaças → Histórico de proteção →
> Ações → Restaurar**, depois adicione a pasta `%LOCALAPPDATA%\Athena` nas **Exclusões**. Só faça
> isso com o arquivo baixado **desta página**.

## 🔄 Atualizações

Com a Conta Athena conectada pelo GitHub, o Athena procura versões novas ao abrir e a cada 6 horas e
avisa em **Novidades**. A atualização baixa, instala e reabre o app sozinha. Para conferir na hora, ou
ver qual versão está instalada: **Preferências → Sobre & atualizações**.

Se aparecer "esta conta ainda não está na lista de atualizações", mande seu usuário do GitHub para o
Felipe.

---

## O que é o Athena

Um agente num terminal é fácil. Cinco agentes em três repositórios é o trabalho de verdade, e é aí
que as abas de terminal deixam de dar conta: sessões se perdem, os servidores MCP ficam diferentes
de um agente para o outro e ninguém sabe qual agente está fazendo o quê, e onde.

**O Athena é um espaço de trabalho de desktop feito para isso.** Cada agente roda num terminal de
verdade (PTY), dentro de um layout de projeto que fica salvo, guarda a própria sessão e o histórico,
e continua vivo quando você reorganiza a tela. Além disso, o Athena cuida do que os agentes
compartilham: os programas (CLIs), os servidores MCP, as skills e as conversas que você passa de um
para o outro.

Funciona no Windows, no macOS e no Linux, guarda tudo no seu computador primeiro, e é feito com
Tauri, Rust, React e `xterm.js`. “Local-first” fala de onde ficam os seus dados de trabalho, não é
uma garantia de funcionar sem internet: a busca por atualizações e a consulta de uso dos provedores
vêm ligadas, e a sincronização manual por GitHub Gist já está disponível. O
[guia de privacidade](./docs/PRIVACY.md) explica o que vai para a rede.

## Agentes

| | Agente | Comando | |
|:-:|---|---|---|
| <img src="./src/assets/claude-code.png" width="28" height="28" alt=""> | **Claude Code** | `claude` | Retoma a sessão, cartões de uso, histórico local |
| <img src="./src/assets/codex.png" width="28" height="28" alt=""> | **Codex** | `codex` | Retoma a sessão, cartões de uso |
| <picture><source media="(prefers-color-scheme: dark)" srcset="./docs/assets/agents/copilot-dark.svg"><img src="./docs/assets/agents/copilot-light.svg" width="28" height="28" alt=""></picture> | **GitHub Copilot CLI** | `copilot` | |
| <picture><source media="(prefers-color-scheme: dark)" srcset="./docs/assets/agents/cursor-dark.svg"><img src="./docs/assets/agents/cursor-light.svg" width="28" height="28" alt=""></picture> | **Cursor** | `cursor-agent` | Retoma a sessão |
| <img src="./src/assets/antigravity.png" width="28" height="28" alt=""> | **Antigravity** | `agy` | Cartões de uso |
| <picture><source media="(prefers-color-scheme: dark)" srcset="./docs/assets/agents/opencode-dark.png"><img src="./docs/assets/agents/opencode-light.png" width="28" height="28" alt=""></picture> | **OpenCode** | `opencode` | Retoma a sessão |
| <img src="./src/assets/kiro.svg" width="28" height="28" alt=""> | **Kiro CLI** | `kiro-cli` | |
| <picture><source media="(prefers-color-scheme: dark)" srcset="./docs/assets/agents/kimi-dark.svg"><img src="./docs/assets/agents/kimi-light.svg" width="28" height="28" alt=""></picture> | **Kimi Code** | `kimi` | |
| <picture><source media="(prefers-color-scheme: dark)" srcset="./docs/assets/agents/grok-dark.svg"><img src="./docs/assets/agents/grok-light.svg" width="28" height="28" alt=""></picture> | **Grok Build** | `grok` | |
| <picture><source media="(prefers-color-scheme: dark)" srcset="./docs/assets/agents/codewhale-dark.svg"><img src="./docs/assets/agents/codewhale-light.svg" width="28" height="28" alt=""></picture> | **Codewhale** | `codewhale` | |
| <picture><source media="(prefers-color-scheme: dark)" srcset="./docs/assets/agents/mimo-dark.svg"><img src="./docs/assets/agents/mimo-light.svg" width="28" height="28" alt=""></picture> | **Mimo** | `mimo` | |
| <img src="./docs/assets/agents/freebuff.png" width="28" height="28" alt=""> | **Freebuff** | `freebuff` | |
| <picture><source media="(prefers-color-scheme: dark)" srcset="./docs/assets/agents/shell-dark.svg"><img src="./docs/assets/agents/shell-light.svg" width="28" height="28" alt=""></picture> | **Terminal** | pwsh / bash / zsh | O terminal comum, no mesmo formato de painel |
| <picture><source media="(prefers-color-scheme: dark)" srcset="./docs/assets/agents/wsl-dark.svg"><img src="./docs/assets/agents/wsl-light.svg" width="28" height="28" alt=""></picture> | **WSL** | `wsl.exe` | A distribuição padrão, como terminal (Windows) |

Os agentes que faltam podem ser instalados, atualizados e desinstalados de dentro do Athena. Ele
verifica o que existe no computador (Node, npm, WinGet, Scoop, Chocolatey), oferece só os métodos que
funcionam ali e prefere o instalador oficial de cada empresa. Agentes já instalados são encontrados
sozinhos, e você também pode apontar um caminho manualmente. Um plugin pode acrescentar um agente
próprio a essa lista.

Os agentes também podem passar pelo [9router](https://github.com/decolua/9router), um proxy local que
distribui o tráfego entre provedores e troca de provedor sozinho quando um falha. O Athena instala e
roda uma cópia própria, com versão fixa, sem mexer nos seus pacotes globais do npm. Vem desligado e só
vale para os terminais abertos depois de ligar.

## O que ele faz

**Chat para todos os agentes**

- Claude, Codex, Kimi, Grok, Antigravity e Hermes abrem como chat: os passos numa linha do tempo, os
  comandos com a saída, as edições como diff, os pedidos de aprovação, o plano como checklist, o
  seletor de modelo e de esforço e o medidor de contexto. O terminal continua a um clique.
- **Modo Mestre:** o Claude avalia cada pedido e manda o trabalho para o modelo certo.
- **Agentes primos:** ligue um chat do Codex a um chat do Claude com um clique. O Claude passa tarefas
  para o Codex, e você acompanha cada uma ao vivo.
- **Painel MCP** dentro do chat, com o status de cada servidor, login pelo navegador e liga/desliga.

**Rodar agentes em paralelo**

- Projetos, grupos e subgrupos organizam os repositórios; cada projeto aberto vira um contêiner com
  os próprios painéis.
- Um agente por painel, ou vários agentes como sub-abas no mesmo painel, cada um com o próprio
  terminal, pasta de trabalho e sessão.
- Layouts automático, destaque, lateral e grade personalizada, editáveis direto na grade.
- Fechar um contêiner só esconde: o processo continua rodando.

**Não perder o contexto**

- As sessões do Claude Code, do Codex, do Cursor e do OpenCode voltam depois de um travamento ou de
  reiniciar o computador.
- **Conversas recentes** lista as conversas da pasta de um painel e reabre qualquer uma.
- Uma conversa do Claude Code pode **passar para o Codex** (e voltar) por um pacote de contexto com os
  dados sensíveis apagados, sem copiar a conversa na mão. A limpeza é feita da melhor forma possível,
  então revise o pacote antes de começar no outro agente.
- O histórico de cada terminal fica salvo, então ao reabrir você vê o que aconteceu antes.

**Cuidar do que os agentes compartilham**

- **Aba MCP:** todos os servidores MCP configurados no computador, agrupados por servidor, mostrando
  quais agentes têm cada um, lidos das configurações do Claude Code, do Codex, do Cursor, do
  OpenCode e do Antigravity. Dá para adicionar, remover, copiar um servidor de um agente para outro,
  buscar no registro oficial e pedir a cada agente para confirmar que alcança o servidor. Toda
  alteração tem backup e é gravada de forma segura.
- **Aba Skills:** as skills instaladas em cada agente; uma skill compartilhada aparece uma vez só.
- **Second Brain:** o seu cofre de notas (Obsidian) indexado para todos os agentes, com grafo e editor.
- **Graphify:** um grafo do código do projeto, entregue aos agentes como servidor MCP.

**Ampliar com plugins**

- Os recursos entram como **plugins**. Os oficiais (Lista de tarefas, Git, Pacote de temas) vêm no
  instalador e podem ser desligados em **Preferências → Plugins**, sem reiniciar.
- Um plugin pode acrescentar um painel, uma aba na barra lateral, um comando na paleta, um tema
  completo ou um novo agente. Ele declara o que precisa no manifesto, e o app recusa qualquer coisa
  que não foi pedida.
- **Catálogo de plugins:** plugins de outras pessoas aparecem dentro do Athena com as permissões
  explicadas e instalam (e atualizam) com um clique. Cada pacote é conferido por uma soma SHA-256, e
  um plugin instalado chega desligado e passa por uma tela de confiança antes de rodar.

**Publicar um plugin**

Um plugin é uma pasta com o mesmo nome do `id` do seu `plugin.json`, ao lado de um `main.js` que usa
o `window.athena` (o React já vem junto; nunca empacote o seu). O manifesto declara as abas, os
comandos e as permissões; o código implementa.

1. **Teste no seu computador.** Coloque a pasta em `<perfil>/plugins/<id>/` ou use **Preferências →
   Plugins → Importar plugin**. Ele chega desligado; ao ligar, passa pela tela de confiança.
2. **Gere um zip.** Compacte a pasta, calcule o SHA-256 e anexe a uma release:
   `zip -r meu-plugin.zip meu-plugin && sha256sum meu-plugin.zip`.
3. **Entre no catálogo.** Abra um pull request neste repositório acrescentando uma entrada em
   [`plugins.json`](plugins.json) com `id`, `name`, `downloadUrl` e, para instalar de dentro do
   Athena, `package.url` e `package.sha256`. Calcule o SHA-256 de novo sempre que o zip mudar.
4. Depois do merge, o catálogo chega a todos em até seis horas, ou na hora em **Atualizar**.

Entrar no catálogo é uma pessoa lendo o seu pull request, não uma auditoria: o plugin continua chegando
desligado e passando pela tela de confiança. `docs/examples/notes-plugin/` é um plugin funcional em
JavaScript puro, sem etapa de build; o [guia de plugins](docs/PLUGINS.md) tem o contrato completo.

**Manter o controle**

- Uso de memória RAM no topo da janela; desligue um terminal ou suspenda um grupo inteiro para liberar
  memória.
- Painel de Git por projeto (status, stage, commit, branches, diffs) e worktrees para tarefas em
  paralelo.
- **Revisão de Pull Request:** encontra o PR aberto no GitHub de um worktree pelo `gh`, mostra os
  dados e pode começar uma revisão por IA dentro do mesmo worktree, só lendo, sem commit, push,
  merge ou comentário. O merge continua sendo um clique seu, e é bloqueado se o PR mudou, é rascunho
  ou tem conflito. Nenhum token do GitHub é guardado; quem autentica é o `gh`.
- Painéis de conteúdo ao lado dos terminais: arquivos, Markdown, diffs, imagens, vídeo e navegador.
- Tarefas por projeto com Pomodoro, perfis separados, backup local, temas da interface e do terminal,
  e o app em português, inglês e chinês.
- **Quadro de orquestração:** um agente líder divide o trabalho entre Claude e Codex rodando em
  paralelo, cada um opcionalmente no próprio worktree, com status, custo, tokens e diff no cartão.
  Vem desligado.
- **Ditado por voz** com um modelo que roda no computador, e **Conta Athena** que sincroniza suas
  preferências e projetos entre computadores. Os dois são opcionais.
- **Celular:** acompanhe e responda os agentes pelo celular, pela nuvem ou pela rede local (pareado
  por QR code). Vem desligado. Pela rede local a conexão usa HTTP/WebSocket sem criptografia, então
  ligue só numa rede confiável. Perfis novos só leem; responder aos agentes exige ligar a entrada à
  parte.
- **Spotify** tocando agora, com as credenciais do seu próprio app do Spotify em **Preferências →
  Spotify**.

## Conceitos

| | |
|---|---|
| **Grupo** | Um conjunto de projetos que abre, recolhe e suspende junto. |
| **Projeto** | Um contexto de trabalho salvo: terminais, layout, cor e estado. |
| **Contêiner** | A moldura visível de um projeto aberto. Fechar não mata nada. |
| **Painel** | Uma área de terminal dentro de um contêiner. |
| **Sub-aba** | Outra sessão de agente ou terminal dentro do mesmo painel. |
| **PTY** | O processo de verdade por trás, que vive independente da tela. |

## Filosofia

Um núcleo enxuto, com recursos opcionais, mais perto do Obsidian do que de uma IDE que faz tudo. O
que não é essencial vem atrás de uma opção para ligar, e uma instalação limpa continua sendo uma boa
experiência. Coerência acima de quantidade.

## Rodar a partir do código

```sh
git clone https://github.com/liberty-gardenal/athena.git
cd athena
npm install
npm run app
```

Precisa de Node.js 18 ou mais novo, Rust estável, Visual Studio Build Tools no Windows e as
dependências do Tauri no Linux:

```sh
sudo apt install -y libwebkit2gtk-4.1-dev libappindicator3-dev librsvg2-dev patchelf
```

```sh
npm run app          # app de desktop com recarga automática
npm run dev          # só a interface
npm run build        # confere os tipos e gera a interface
npm run tauri build  # instaladores → src-tauri/target/release/bundle/
```

## Comando no terminal

Instale o comando `athena` em **Preferências → Integrações → Comando no terminal**:

```bash
athena                 # abre a pasta atual como projeto
athena ~/algum/projeto # abre a pasta indicada
```

Se a pasta já é um projeto, ele é trazido para a tela em vez de duplicado. Se o Athena já está
aberto, a janela existente vem para a frente. O comando fica em `~/.local/bin/athena` (macOS/Linux)
ou `%LOCALAPPDATA%\Athena\bin\athena.cmd` (Windows); instale de novo se mover o app.

## Próximos passos

- [x] Espaço de trabalho multiagente com projetos, grupos, contêineres e sub-abas.
- [x] Terminais de verdade, com histórico e sessões que voltam.
- [x] Instalar, atualizar e desinstalar agentes; gerenciar MCP e skills.
- [x] Chat para todos os agentes, Modo Mestre e agentes primos.
- [x] Versões para Windows, Linux e macOS, com atualização automática.
- [ ] Assinatura digital no Windows e autenticação da Apple no macOS.
- [ ] Mais testes em Linux e macOS de verdade.

## Contribuir

Contribuições são bem-vindas. O [`CONTRIBUTING.md`](CONTRIBUTING.md) explica a configuração, a
organização do projeto e as regras da casa. As formas mais fáceis de ajudar:

- Relatar um bug com os passos para reproduzir, ou sugerir um recurso explicando o que ele melhora.
- Melhorar a documentação e as capturas de tela, e testar no Linux e no macOS, que são os menos
  testados.

Para mudanças maiores, abra uma issue antes para conversar sobre o caminho.

## Licença

O código é distribuído sob a **AGPL-3.0-or-later**. Versões modificadas que forem distribuídas, ou
oferecidas a usuários pela rede, precisam disponibilizar o código-fonte sob a mesma licença. Veja o
[`LICENSE`](LICENSE) e o [`NOTICE`](NOTICE).

## Créditos

O **Athena** é criado e mantido por **Felipe Gardenal**
([liberty-gardenal](https://github.com/liberty-gardenal)).

Ele nasceu como um fork independente do [Alethe](https://github.com/Kc1t/alethe-agents), de
[Kauã Miguel](https://github.com/Kc1t), e mantém os avisos de direitos autorais e a licença do Alethe,
como a AGPL exige. O nome, o logo, o ícone e a marca do Alethe pertencem ao autor dele e não são usados
aqui; o Athena não tem vínculo com o Alethe nem é endossado por ele. Veja o
[`TRADEMARK.md`](TRADEMARK.md).

## Contato

- Segurança: [`SECURITY.md`](SECURITY.md)
- Privacidade e dados: [`docs/PRIVACY.md`](docs/PRIVACY.md)
- Mantenedor: Felipe Gardenal ([liberty-gardenal](https://github.com/liberty-gardenal))
- Bugs e sugestões: <https://github.com/liberty-gardenal/athena/issues>
