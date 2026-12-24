// invoke.mjs: turns a roster model into the exact arguments its CLI expects.
//
// A roster id is "<cli>/<rest>", but <rest> is not always what the CLI wants after --model:
//   opencode  needs provider/model, so gateway models keep "opencode/" and OpenRouter models
//             need "openrouter/" in front. "opencode run -m deepseek-v4.1-flash-free" fails.
//   kilo      needs provider/model too, and its provider is "kilo".
//   cline     takes the provider in its own flag.
//   aider/agy take <rest> unchanged.

export function stripCli(cli, id) {
  return id.startsWith(cli + '/') ? id.slice(cli.length + 1) : id;
}

export function cliModel(model) {
  const rest = stripCli(model.cli, model.id);
  switch (model.cli) {
    case 'opencode':
      if (model.quota_pool === 'opencode_gateway') return { model: `opencode/${rest}` };
      if (model.quota_pool === 'openrouter_free' && !rest.startsWith('openrouter/')) return { model: `openrouter/${rest}` };
      return { model: rest };
    case 'kilo':
      return { model: `kilo/${rest}` };
    case 'cline': {
      // "cline-free/..." is a model family on cline's own gateway, not a provider name.
      if (rest.startsWith('cline-free/') || !rest.includes('/')) return { provider: 'cline', model: rest };
      const i = rest.indexOf('/');
      return { provider: rest.slice(0, i), model: rest.slice(i + 1) };
    }
    default:
      return { model: rest };
  }
}

// Relay flags for a model given as { provider?, model }.
export function modelArgs({ provider, model }) {
  return [...(provider ? ['--provider', provider] : []), '--model', model];
}

export function readOnlyArgs(cli) {
  return [cli === 'cline' ? '--plan' : '--read-only'];
}

// What a headless run needs to do real work on this machine. These lift the CLI's own guards:
//   agy    cannot answer a permission prompt, so without this every command is denied and the step
//          produces nothing.
//   aider  runs shell commands only when allowed, and maps the whole enclosing git repo unless it
//          is told to stay in --cd.
export function writeArgs(cli) {
  if (cli === 'agy') return ['--dangerously-skip-permissions'];
  if (cli === 'aider') return ['--subtree-only', '--allow-shell'];
  return [];
}

// Find the roster row behind a config.json lane. Exact CLI arguments first; a last-segment match
// only counts when it is unambiguous, so two providers' copies of one model never get mixed up.
export function rosterModelFor(lane, models) {
  const mine = models.filter((m) => m.cli === lane.implementer);
  const same = (m) => {
    const a = cliModel(m);
    return a.model === lane.model && (!lane.provider || !a.provider || a.provider === lane.provider);
  };
  const exact = mine.find(same) || mine.find((m) => m.id === `${lane.implementer}/${lane.model}`);
  if (exact) return exact;
  const tail = String(lane.model).split('/').pop();
  const byTail = mine.filter((m) => m.id.split('/').pop() === tail);
  return byTail.length === 1 ? byTail[0] : null;
}
