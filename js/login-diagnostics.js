import { github } from './github.js';
import { AppError, esc, friendlyError } from './utils.js';

// Somente metadados explícitos entram no relatório. Nunca serializar erros,
// cofres, cabeçalhos, credenciais ou conteúdo dos arquivos.
const redact = (value, token = '') => {
  let text = String(value ?? '');
  if (token) text = text.split(token).join('[token oculto]');
  return text.replace(/(?:github_pat_|gh[pousr]_)[A-Za-z0-9_]+/g, '[token oculto]');
};

function requestDetails(error) {
  const e = error?.githubError || error;
  if (e?.name !== 'GitHubError') return [];
  const d = e.diagnostic || {};
  return [
    `HTTP: ${e.status || 'sem resposta'}`,
    `Requisição: ${d.method || 'GET'} ${d.path || '(não disponível)'}`,
    `Resposta do GitHub: ${e.message}`,
    `ID da requisição: ${d.requestId || '(não informado pelo navegador)'}`,
    ...(d.rateRemaining != null ? [`Requisições restantes: ${d.rateRemaining}`] : []),
    ...(d.rateReset ? [`Renovação do limite (Unix): ${d.rateReset}`] : []),
    ...(d.retryAfter ? [`Tentar novamente após: ${d.retryAfter} segundos`] : []),
  ];
}

export async function diagnoseLogin(context, action) {
  const started = new Date().toISOString();
  const steps = [];
  const step = (label) => steps.push(label);
  try {
    return await action(step);
  } catch (error) {
    // Preserva o fluxo de troca de senha e os dados necessários para reabrir o cofre.
    if (error?.vault && error?.env) throw error;
    const { ref, profile, name, token } = context;
    const path = profile ? `dados-${profile}.json` : null;
    const source = error?.githubError || error;
    const checks = [];
    let message = friendlyError(error);
    let code = source?.name === 'GitHubError' ? `GITHUB_${source.status || 'SEM_RESPOSTA'}` : error?.name || 'ERRO_LOCAL';
    if (source?.status === 404 && path && source.diagnostic?.path?.endsWith(`/contents/${encodeURIComponent(path)}`)) {
      code = 'PERFIL_ARQUIVO_404';
      message = `Não foi possível ler o arquivo ${path} do perfil “${name || profile}”: o GitHub respondeu HTTP 404. A senha pessoal ainda não foi validada.`;
      // As verificações são apenas leituras; não recriam nem substituem dados.
      try {
        const repo = await github.getRepo(token, ref);
        checks.push(`Acesso ao repositório: OK; branch padrão: ${repo.default_branch || '(não informada)'}`);
        const couple = await github.getFile(token, ref, 'casal.json');
        if (couple.notFound) {
          checks.push('Leitura de casal.json: HTTP 404', ...requestDetails(couple.error));
          message += ' O arquivo casal.json também não pôde ser lido. Confira o repositório, a branch padrão e o acesso do token aos arquivos.';
        } else {
          checks.push('Leitura de casal.json: OK');
          context.onMissingPersonal?.();
          message += ' O repositório e casal.json estão acessíveis, mas o arquivo pessoal não foi localizado na branch padrão. Verifique se a criação do perfil terminou e se o arquivo foi removido, renomeado ou salvo em outra pasta/branch.';
        }
      } catch (checkError) {
        checks.push('Verificação adicional falhou:', ...requestDetails(checkError));
        message += ' Não foi possível confirmar o acesso atual aos dados. Confira o repositório e a validade/permissões do token.';
      }
    }
    const report = [
      'Diagnóstico de acesso — v1',
      `Data (UTC): ${started}`,
      `Código: ${code}`,
      `Repositório: ${ref ? `${ref.owner}/${ref.repo}` : '(não informado)'}`,
      `Perfil: ${name || profile || '(ainda não selecionado)'}`,
      ...(profile ? [`ID do perfil: ${profile}`, `Arquivo pessoal esperado: ${path}`] : []),
      'Branch consultada: padrão do repositório',
      `Etapa da falha: ${steps.at(-1) || 'Iniciar acesso'}`,
      ...steps.map((label, i) => `${i + 1}. ${label}${i < steps.length - 1 ? ' — concluída' : ' — falhou'}`),
      ...requestDetails(error),
      ...checks,
      `Mensagem: ${message}`,
    ].join('\n');
    const result = new AppError(redact(message, token));
    if (error?.name === 'WrongPasswordError') result.name = 'WrongPasswordError';
    result.loginDiagnostic = redact(report, token);
    throw result;
  }
}

export function showLoginError(element, error) {
  const message = friendlyError(error);
  element.setAttribute('role', 'alert');
  element.textContent = message;
  if (!error.loginDiagnostic) return;
  const details = document.createElement('details');
  details.className = 'login-diagnostic';
  details.open = true;
  details.innerHTML = `<summary>Detalhes do diagnóstico</summary><pre>${esc(error.loginDiagnostic)}</pre>
    <button class="btn btn-block" type="button">Copiar diagnóstico</button>`;
  details.querySelector('button').addEventListener('click', async (event) => {
    const button = event.currentTarget;
    try {
      await navigator.clipboard.writeText(error.loginDiagnostic);
      button.textContent = 'Diagnóstico copiado';
    } catch {
      const range = document.createRange();
      range.selectNodeContents(details.querySelector('pre'));
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      details.querySelector('button').textContent = 'Texto selecionado — use Copiar';
    }
  });
  element.append(details);
}
