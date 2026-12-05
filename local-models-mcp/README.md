# Conector local de modelos para o Claude (LM Studio e Draw Things)

Um servidor MCP pequeno que roda no seu computador e deixa o Claude **delegar tarefas de texto aos modelos locais do LM Studio** e **gerar imagens no Draw Things**. O Claude continua como coordenador: escreve a tarefa, manda para o modelo local, recebe a resposta e revisa antes de usar.

- Um único arquivo (`server.mjs`), sem dependências, sem OAuth, sem Docker.
- Fala com o servidor do LM Studio compatível com a API da OpenAI (`http://localhost:1234/v1`) e com a API HTTP do Draw Things (`http://localhost:7860`).
- Os dois são opcionais: se só um estiver ligado, as ferramentas do outro apenas avisam que ele está desligado.
- Transporte stdio: o próprio Claude Desktop ou Claude Code abre o processo quando precisa.

```
                                         ┌──HTTP──▶  LM Studio   (localhost:1234)  texto
Claude (Desktop ou Code)  ──stdio──▶  server.mjs
                                         └──HTTP──▶  Draw Things (localhost:7860)  imagens
O resultado volta para o Claude, que revisa antes de usar.
```

## Ferramentas

| Ferramenta | O que faz |
|---|---|
| `delegate` | Envia uma tarefa ao modelo local. Parâmetros: `task` (obrigatório), `context`, `model`, `system`, `temperature`, `max_tokens`, `include_reasoning`. Se o modelo demorar mais que ~50 s, devolve um `job_id`. |
| `generate_image` | Gera imagem no Draw Things. Parâmetros: `prompt` (obrigatório), `negative_prompt`, `width`, `height`, `steps`, `guidance_scale`, `seed`, `model`, `sampler`, `batch_count`, e `image_path` + `strength` para transformar uma imagem existente. Modelo, tamanho, passos, sampler e guidance não informados usam o que está selecionado no app; prompt, prompt negativo, seed (aleatória se não vier) e strength vão sempre, para a imagem que está na tela do app não vazar para o resultado. Salva PNG em disco e mostra na conversa. |
| `check_job` | Busca o resultado de um `delegate` ou `generate_image` que devolveu `job_id`. |
| `list_models` | Lista os modelos do LM Studio (`GET /v1/models`) e diz qual é o padrão. |
| `list_jobs` | Lista os últimos trabalhos, para achar um `job_id` perdido. |

O modelo local só vê o que vai em `task` e `context`: não vê a conversa, os arquivos nem as ferramentas do Claude. Blocos `<think>…</think>` de modelos de raciocínio (Qwen3, DeepSeek-R1) são retirados da resposta; peça `include_reasoning: true` para vê-los.

**Editar imagens no Draw Things.** Há dois jeitos, e quem decide é o modelo selecionado no app:
- **Modelos de edição por instrução** (Qwen Image Edit 2511, FLUX.2 [klein] 9B KV): mande `image_path`, `strength: 1` e a mudança em forma de ordem no `prompt` ("deixe a maçã verde"). O modelo usa a imagem como referência e muda só o que foi pedido.
- **Modelos clássicos** (SD 1.5, SDXL, FLUX dev): mande `image_path` e `strength` entre 0,4 e 0,8, e descreva no `prompt` a imagem final inteira. Quanto maior o strength, mais ela muda.

Testado em 05/12/2026 num Mac mini de 64 GB: com o **Qwen Image Edit 2511**, `strength: 1` e `steps: 20`, "Make the apple green. Keep everything else the same." deixou só a maçã verde, e "Turn this into a watercolor painting" virou aquarela. Cada edição levou cerca de 2 minutos em 512×512. Já com o FLUX.3 [klein] Base, que não é um modelo de edição, a edição devolveu quase a mesma imagem com qualquer strength. Edição com várias imagens de referência só funciona pela API gRPC do Draw Things, que este conector não usa. Com modelos de referência, a imagem que está na tela do app pode entrar na geração, então mantenha a tela limpa.

Gerar imagem costuma levar de 20 s a alguns minutos num Mac, então o normal é o `generate_image` devolver um `job_id` e o Claude chamar `check_job` depois. As imagens ficam em `~/Pictures/Claude Draw Things`.

Os trabalhos ficam na memória do processo. Se o Claude reiniciar o conector, os `job_id` antigos somem.

## Requisitos

- **Node.js 18 ou mais novo** (`node --version`). Instale em <https://nodejs.org> se não tiver.
- **LM Studio** com pelo menos um modelo baixado e o **servidor local ligado**: aba *Developer* → *Start Server* (ou, no terminal, `lms server start`). Para conferir, abra <http://localhost:1234/v1/models> no navegador.
- **Draw Things** (opcional) com a **API ligada**, como abaixo.

> **Usa o Bionic?** O Bionic (app de agente da mesma empresa do LM Studio) usa o mesmo servidor local e os mesmos modelos do LM Studio. Dá para ligar o servidor pelas *Configurações → API de modelos locais → Servidor de API local* do Bionic ou com `~/.lmstudio/bin/lms server start`. A porta pode não ser 1234: veja a *URL base* nessa tela ou a mensagem do `lms server start` (por exemplo, `running on port 1235`). Depois coloque essa URL em `LMSTUDIO_URL`, por exemplo `http://localhost:1235/v1`.

### Ligar a API do Draw Things

1. Abra o Draw Things e escolha o modelo e as configurações que quer usar por padrão (o conector usa o que estiver selecionado no app).
2. Nas configurações do app (ícone de engrenagem, seção avançada/servidor), ative **API Server**.
3. Escolha o protocolo **HTTP** (não gRPC), a porta **7860** e deixe o acesso só em **localhost**.
4. Deixe o app aberto enquanto usa o conector.
5. Para conferir, no Terminal: `curl http://localhost:7860` deve responder com um JSON das configurações atuais.

Os nomes exatos dos itens podem mudar entre versões do app; o que importa é API Server ligado, HTTP e porta 7860. Se usar outra porta, ajuste `DRAWTHINGS_URL`.

Baixe este repositório (ou só a pasta `local-models-mcp`) para um lugar fixo, por exemplo:

```bash
git clone https://github.com/Kischi/gemini-mcp.git ~/mcp/gemini-mcp
```

O caminho do servidor fica então `~/mcp/gemini-mcp/local-models-mcp/server.mjs`. Nos exemplos abaixo, troque `/CAMINHO/COMPLETO` pelo caminho real (o Claude Desktop não entende `~`).

## Instalar no Claude Desktop

1. Abra o arquivo de configuração (no app: *Settings → Developer → Edit Config*):
   - macOS: `~/Library/Application Support/Claude/claude_desktop_config.json`
   - Windows: `%APPDATA%\Claude\claude_desktop_config.json`
2. Acrescente o servidor dentro de `mcpServers` (crie a chave se não existir):

```json
{
  "mcpServers": {
    "local-models": {
      "command": "node",
      "args": ["/CAMINHO/COMPLETO/gemini-mcp/local-models-mcp/server.mjs"],
      "env": {
        "LMSTUDIO_URL": "http://localhost:1234/v1",
        "DRAWTHINGS_URL": "http://localhost:7860"
      }
    }
  }
}
```

   No Windows, use barras duplas: `"C:\\Users\\voce\\mcp\\gemini-mcp\\local-models-mcp\\server.mjs"`.

3. Feche o Claude Desktop por completo e abra de novo. As ferramentas aparecem no menu de ferramentas da conversa.

Se aparecer erro de que `node` não foi encontrado (comum no macOS), troque `"command": "node"` pelo caminho completo que o comando `which node` mostra, por exemplo `/opt/homebrew/bin/node`.

## Instalar no Claude Code

```bash
claude mcp add local-models --scope user \
  --env LMSTUDIO_URL=http://localhost:1234/v1 \
  --env DRAWTHINGS_URL=http://localhost:7860 \
  -- node /CAMINHO/COMPLETO/gemini-mcp/local-models-mcp/server.mjs
```

`--scope user` deixa o conector disponível em todos os projetos. Confira com `claude mcp list` e, dentro de uma sessão, com `/mcp`.

## Configuração opcional

| Variável | Padrão | Para que serve |
|---|---|---|
| `LMSTUDIO_URL` | `http://localhost:1234/v1` | Endereço da API. Use outro host/porta se o LM Studio estiver em outra máquina da rede. |
| `LMSTUDIO_API_KEY` | vazio | Token, se você ligou a exigência de autenticação no servidor do LM Studio. |
| `LMSTUDIO_DEFAULT_MODEL` | primeiro modelo de chat listado | Modelo usado quando o Claude não escolhe um. Ex.: `qwen/qwen3-8b`. |
| `LMSTUDIO_ALLOW_LOAD` | vazio (desligado) | Com `1`, o `delegate` pode pedir um modelo que ainda não está carregado, e o LM Studio carrega na hora. Desligado por segurança: um modelo grande pode ocupar quase toda a memória e travar o Mac. |
| `LMSTUDIO_WAIT_SECONDS` | `50` | Quanto o `delegate` espera antes de devolver um `job_id`. |
| `LMSTUDIO_TIMEOUT_SECONDS` | `1800` | Limite de uma geração (texto ou imagem). |
| `DRAWTHINGS_URL` | `http://localhost:7860` | Endereço da API HTTP do Draw Things. |
| `DRAWTHINGS_OUTPUT_DIR` | `~/Pictures/Claude Draw Things` | Pasta onde as imagens são salvas. |

Por padrão, o conector **só usa modelos que já estão carregados** no LM Studio ou no Bionic. Se você pedir um modelo que não está carregado, ele recusa e avisa, em vez de deixar o LM Studio carregar outro modelo grande ao lado do que já está na memória. Antes de usar, carregue um modelo que caiba com folga na RAM livre. Se ligar `LMSTUDIO_ALLOW_LOAD=1`, o primeiro carregamento pode levar alguns minutos; é para isso que existe o `check_job`.

## Como pedir ao Claude

- "Use o modelo local para resumir este texto e depois revise o resumo."
- "Delegue ao LM Studio a primeira versão dessa função e corrija o que estiver errado."
- "Quais modelos locais eu tenho?"
- "Gere no Draw Things uma ilustração de um farol ao entardecer, 1024x1024."
- "Peça ao modelo local um prompt de imagem em inglês e gere a imagem no Draw Things."

## Teste

```bash
node local-models-mcp/tests/run.mjs
```

Sobe um LM Studio falso e conversa com o servidor por stdio, cobrindo todas as ferramentas, trabalhos lentos, img2img, erros e os dois apps desligados. Não precisa do LM Studio nem do Draw Things de verdade.
