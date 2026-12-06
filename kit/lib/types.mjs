// TypeScript declarations for one program, from its caveat-interface/0.1
// interface (spec/caveat-interface-0.1.md), and typed() to use them with a
// session. The declarations are types only: they change nothing a session does.

export const INTERFACE_SCHEMA = 'caveat-interface/0.1';

const quote = name => JSON.stringify(name);
const union = names => (names.length ? names.map(quote).join(' | ') : 'never');
const key = name => (/^[A-Za-z_$][\w$]*$/.test(name) ? name : quote(name));

function payloadField(parameter) {
  switch (parameter.type) {
    case 'number': return 'number';
    case 'id': return 'string';
    case 'entity':
    case 'member': return union(parameter.members);
    default: throw new Error(`parameter ${parameter.name} has an unknown type ${parameter.type}`);
  }
}

const VALUE_TYPES = { number: 'number', boolean: 'boolean', text: 'string' };

const PYTHON_KEYWORDS = new Set([
  'False', 'None', 'True', 'and', 'as', 'assert', 'async', 'await', 'break',
  'class', 'continue', 'def', 'del', 'elif', 'else', 'except', 'finally',
  'for', 'from', 'global', 'if', 'import', 'in', 'is', 'lambda', 'nonlocal',
  'not', 'or', 'pass', 'raise', 'return', 'try', 'while', 'with', 'yield',
]);

const PYTHON_VALUE_TYPES = {
  number: 'Union[int, float]',
  boolean: 'bool',
  text: 'str',
};

const isPythonIdentifier = name =>
  /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && !PYTHON_KEYWORDS.has(name) && !name.startsWith('__');

function pascalCase(name) {
  const parts = name.split(/[^A-Za-z0-9]+/).filter(Boolean);
  const joined = parts.map(part => part[0].toUpperCase() + part.slice(1)).join('');
  if (!joined) return 'Item';
  return /^[0-9]/.test(joined) ? `T${joined}` : joined;
}

function formatPythonGeneric(kind, items, indent = '') {
  const oneLine = `${kind}[${items.join(', ')}]`;
  if (indent.length + oneLine.length <= 100) return oneLine;
  const inner = `${indent}    `;
  return `${kind}[\n${items.map(item => `${inner}${item},`).join('\n')}\n${indent}]`;
}

function emitTypedDict(lines, name, fields, { total = true, base = null } = {}) {
  if (fields.length === 0) {
    const header = base
      ? (total ? `${base}` : `${base}, total=False`)
      : (total ? 'TypedDict' : 'TypedDict, total=False');
    lines.push(`class ${name}(${header}):`);
    lines.push('    pass');
    return;
  }
  const allIdent = fields.every(field => isPythonIdentifier(field.name));
  if (allIdent) {
    const header = base
      ? (total ? `${base}` : `${base}, total=False`)
      : (total ? 'TypedDict' : 'TypedDict, total=False');
    lines.push(`class ${name}(${header}):`);
    for (const field of fields) lines.push(`    ${field.name}: ${field.type}`);
    return;
  }
  lines.push(`${name} = TypedDict(`);
  lines.push(`    ${quote(name)},`);
  lines.push('    {');
  for (const field of fields) lines.push(`        ${quote(field.name)}: ${field.type},`);
  lines.push('    },');
  if (!total) lines.push('    total=False,');
  lines.push(')');
}

/**
 * The text of a Python typing module for one program (CPython 3.9+, zero
 * runtime dependencies outside the standard library). `program` names the
 * source in its header.
 */
export function pythonDeclarations(programInterface, { program = 'the program' } = {}) {
  if (programInterface?.schema !== INTERFACE_SCHEMA) {
    throw new Error(`expected a ${INTERFACE_SCHEMA} interface, found ${JSON.stringify(programInterface?.schema)}`);
  }
  const {
    events, states, bindings, cues, decisions, readings, evidence, caveats, claims, agents = [],
  } = programInterface;

  let usesNoReturn = false;
  const pyLiteral = (names, indent = '') => {
    if (names.length === 0) {
      usesNoReturn = true;
      return 'NoReturn';
    }
    return formatPythonGeneric('Literal', names.map(quote), indent);
  };
  const pyUnion = (types, indent = '') => {
    if (types.length === 0) {
      usesNoReturn = true;
      return 'NoReturn';
    }
    if (types.length === 1) return types[0];
    return formatPythonGeneric('Union', types, indent);
  };
  const pyParameterType = (parameter, indent) => {
    switch (parameter.type) {
      case 'number': return 'Union[int, float]';
      case 'id': return 'str';
      case 'entity':
      case 'member': return pyLiteral(parameter.members, indent);
      default: throw new Error(`parameter ${parameter.name} has an unknown type ${parameter.type}`);
    }
  };

  const usedNames = new Set([
    'TYPE_CHECKING', 'Any', 'ClassVar', 'Dict', 'Iterable', 'List', 'Literal', 'NoReturn',
    'Optional', 'Protocol', 'TypedDict', 'Union', 'cast', 'overload',
    'Accepted', 'AcceptedDelta', 'Rejected', 'CaveatSession', 'SessionState', 'ViewField',
    'Bindings', 'EventName', 'ProgramEvent', 'StateName', 'CueName', 'DecisionName',
    'ReadingsName', 'EvidenceName', 'CaveatName', 'ClaimName', 'AgentName',
    'View', 'TypedAcceptedView', 'Session', 'typed',
  ]);
  const allocName = base => {
    let candidate = base;
    let index = 2;
    while (usedNames.has(candidate) || PYTHON_KEYWORDS.has(candidate)) {
      candidate = `${base}_${index++}`;
    }
    usedNames.add(candidate);
    return candidate;
  };

  const body = [];

  // Event payload TypedDicts and queued-event TypedDicts.
  const eventTypes = events.map(event => {
    const stem = pascalCase(event.name);
    const payloadName = allocName(`${stem}Payload`);
    const eventName = allocName(`${stem}Event`);
    return { event, payloadName, eventName };
  });

  for (const { event, payloadName } of eventTypes) {
    const useClass = event.parameters.every(parameter => isPythonIdentifier(parameter.name));
    const indent = useClass ? '    ' : '        ';
    const fields = event.parameters.map(parameter => ({
      name: parameter.name,
      type: pyParameterType(parameter, indent),
    }));
    emitTypedDict(body, payloadName, fields);
    body.push('', '');
  }

  for (const { event, payloadName, eventName } of eventTypes) {
    emitTypedDict(body, eventName, [
      { name: 'event', type: `Literal[${quote(event.name)}]` },
      { name: 'payload', type: payloadName },
    ]);
    body.push('', '');
  }

  // Binding TypedDicts grouped by target.
  const targets = new Map();
  for (const binding of bindings) {
    if (!targets.has(binding.target)) targets.set(binding.target, []);
    targets.get(binding.target).push(binding);
  }
  const targetFields = [];
  for (const [target, list] of targets) {
    const typeName = allocName(`${pascalCase(target)}Bindings`);
    targetFields.push({ name: target, type: typeName });
    const required = list.filter(item => item.always).map(item => ({ name: item.property, type: PYTHON_VALUE_TYPES[item.type] }));
    const optional = list.filter(item => !item.always).map(item => ({ name: item.property, type: PYTHON_VALUE_TYPES[item.type] }));
    if (optional.length === 0) {
      emitTypedDict(body, typeName, required, { total: true });
    } else if (required.length === 0) {
      emitTypedDict(body, typeName, optional, { total: false });
    } else if (required.every(item => isPythonIdentifier(item.name)) && optional.every(item => isPythonIdentifier(item.name))) {
      const baseName = allocName(`_${pascalCase(target)}BindingsRequired`);
      emitTypedDict(body, baseName, required, { total: true });
      body.push('', '');
      emitTypedDict(body, typeName, optional, { total: false, base: baseName });
    } else {
      const all = list.map(item => ({ name: item.property, type: PYTHON_VALUE_TYPES[item.type] }));
      emitTypedDict(body, typeName, all, { total: false });
    }
    body.push('', '');
  }
  emitTypedDict(body, 'Bindings', targetFields, { total: true });
  body.push('', '');

  // Declared name aliases.
  body.push(`EventName = ${pyLiteral(events.map(event => event.name))}`);
  body.push(`ProgramEvent = ${pyUnion(eventTypes.map(item => item.eventName))}`);
  body.push(`StateName = ${pyLiteral(states.map(state => state.name))}`);
  body.push(`CueName = ${pyLiteral(cues.map(cue => cue.name))}`);
  body.push(`DecisionName = ${pyLiteral(decisions.map(series => series.name))}`);
  body.push(`ReadingsName = ${pyLiteral(readings.map(stream => stream.name))}`);
  body.push(`EvidenceName = ${pyLiteral(evidence)}`);
  body.push(`CaveatName = ${pyLiteral(caveats)}`);
  body.push(`ClaimName = ${pyLiteral(claims)}`);
  body.push(`AgentName = ${pyLiteral(agents.map(agent => agent.name))}`);
  body.push('', '');

  // Typed View and AcceptedView protocol.
  body.push(
    'class View(TypedDict):',
    '    schema: Literal["caveat-reactive-view/0.1", "caveat-reactive-view/0.2"]',
    '    sequence: int',
    '    last_event: Optional[str]',
    '    bindings: Bindings',
    '    binding_explanations: Dict[str, Dict[str, Any]]',
    '    cues: List[Dict[str, Any]]',
    '    effects: List[Dict[str, Any]]',
    '    commitments: List[Dict[str, Any]]',
    '    commitment_grounds: Dict[str, Dict[str, Any]]',
    '    decision_series: Dict[str, Dict[str, Any]]',
    '    decision_journal: List[Dict[str, Any]]',
    '    relations: List[Dict[str, Any]]',
    '',
    '',
    'class TypedAcceptedView(Protocol):',
    '    @property',
    '    def view(self) -> View: ...',
    '',
    '    accepted: ClassVar[Literal[True]]',
    '',
    '',
  );

  const agentTypeFor = eventName => {
    if (agents.length === 0) return 'Optional[str]';
    const senders = agents.filter(agent => agent.sends.includes(eventName)).map(agent => agent.name);
    if (senders.length === 0) return 'None';
    return `Optional[${pyLiteral(senders, '        ')}]`;
  };

  const usesOverload = eventTypes.length >= 2;
  const emitDispatchMethods = (methodName, returnType, withFields = false) => {
    if (eventTypes.length === 0) {
      usesNoReturn = true;
      body.push(`    def ${methodName}(`);
      body.push('        self,');
      body.push('        event: NoReturn,');
      body.push('        payload: Optional[Dict[str, Any]] = None,');
      body.push('        *,');
      if (withFields) body.push('        fields: Optional[Iterable[ViewField]] = None,');
      body.push('        agent: Optional[str] = None,');
      body.push(`    ) -> ${returnType}: ...`);
      body.push('');
      return;
    }
    for (const { event, payloadName } of eventTypes) {
      if (usesOverload) body.push('    @overload');
      body.push(`    def ${methodName}(`);
      body.push('        self,');
      body.push(`        event: Literal[${quote(event.name)}],`);
      if (event.parameters.length === 0) {
        body.push(`        payload: Optional[${payloadName}] = None,`);
      } else {
        body.push(`        payload: ${payloadName},`);
      }
      body.push('        *,');
      if (withFields) body.push('        fields: Optional[Iterable[ViewField]] = None,');
      body.push(`        agent: ${agentTypeFor(event.name)} = None,`);
      body.push(`    ) -> ${returnType}: ...`);
      body.push('');
    }
  };

  body.push(
    'class Session(Protocol):',
    '    @property',
    '    def state(self) -> SessionState: ...',
    '',
    '    def __enter__(self) -> Session: ...',
    '',
    '    def __exit__(self, *exc_info: object) -> None: ...',
    '',
  );
  emitDispatchMethods('dispatch', 'Union[Accepted, Rejected]', false);
  emitDispatchMethods('dispatch_view', 'Union[TypedAcceptedView, Rejected]', true);
  emitDispatchMethods('dispatch_view_delta', 'Union[AcceptedDelta, Rejected]', false);
  body.push(
    '    def snapshot(self) -> Dict[str, Any]: ...',
    '',
    '    def snapshot_text(self) -> str: ...',
    '',
    '    def view(self, schema: Literal["0.1", "0.2"] = "0.1") -> View: ...',
    '',
    '    def view_text(self, schema: Literal["0.1", "0.2"] = "0.1") -> str: ...',
    '',
    '    def save(self, *, compact: bool = False, positional: bool = False) -> str: ...',
    '',
    '    def drain_archive(self) -> List[Dict[str, Any]]: ...',
    '',
    '    @property',
    '    def undrained(self) -> int: ...',
    '',
    '    def close(self) -> None: ...',
    '',
    '',
    'def typed(session: CaveatSession) -> Session:',
    '    """Return ``session`` unchanged, typed for this program."""',
    '    return cast(Session, session)',
  );

  const typingImports = [
    'TYPE_CHECKING',
    'Any',
    'ClassVar',
    'Dict',
    'Iterable',
    'List',
    'Literal',
    ...(usesNoReturn ? ['NoReturn'] : []),
    'Optional',
    'Protocol',
    'TypedDict',
    'Union',
    'cast',
    ...(usesOverload ? ['overload'] : []),
  ];

  const header = [
    `# Declarations for ${program}, generated by \`caveat types --python\` from its`,
    `# ${INTERFACE_SCHEMA} interface. Regenerate them when the program changes.`,
    'from __future__ import annotations',
    '',
    'from typing import (',
    ...typingImports.map(name => `    ${name},`),
    ')',
    '',
    'if TYPE_CHECKING:',
    '    from caveat_lang import (',
    '        Accepted,',
    '        AcceptedDelta,',
    '        Rejected,',
    '        SessionState,',
    '        ViewField,',
    '    )',
    '    from caveat_lang import (',
    '        Session as CaveatSession,',
    '    )',
    '',
    '',
  ];

  return `${[...header, ...body].join('\n')}\n`;
}

// The text of a .d.ts module. program names the source in its header; from is
// the module specifier the declarations import the session types from.
export function declarations(programInterface, { program = 'the program', from = 'caveat-lang/types' } = {}) {
  if (programInterface?.schema !== INTERFACE_SCHEMA) {
    throw new Error(`expected a ${INTERFACE_SCHEMA} interface, found ${JSON.stringify(programInterface?.schema)}`);
  }
  const { events, states, bindings, cues, decisions, readings, evidence, caveats, claims, agents = [] } = programInterface;
  const lines = [
    `// Declarations for ${program}, generated by \`caveat types\` from its`,
    `// ${INTERFACE_SCHEMA} interface. Regenerate them when the program changes.`,
    `import type { TypedSession, TypedView } from ${quote(from)};`,
    '',
    '/** What the program accepts and shows. */',
    'export interface Program {',
    '  /** Each event\'s JSON payload. An entity or member is sent by name. */',
    '  events: {',
  ];
  for (const event of events) {
    const fields = event.parameters.map(parameter => `${key(parameter.name)}: ${payloadField(parameter)}`);
    lines.push(`    ${key(event.name)}: ${fields.length ? `{ ${fields.join('; ')} }` : 'Record<string, never>'};`);
  }
  lines.push('  };');
  lines.push('  /** Allowed dispatch senders for each event. A claimed event requires a named sender. */');
  if (agents.length === 0) {
    lines.push("  senders: { [K in keyof Program['events']]: { agent?: undefined } };");
  } else {
    const declared = union(agents.map(agent => agent.name));
    lines.push('  senders: {');
    for (const event of events) {
      const senders = agents.filter(agent => agent.sends.includes(event.name)).map(agent => agent.name);
      const option = senders.length ? `agent: ${union(senders)}` : `agent?: ${declared} | undefined`;
      lines.push(`    ${key(event.name)}: { ${option} };`);
    }
    lines.push('  };');
  }
  lines.push('  /** Displayed values by target and property; an optional one is shown only while a condition holds. */');
  lines.push('  bindings: {');
  const targets = new Map();
  for (const binding of bindings) {
    if (!targets.has(binding.target)) targets.set(binding.target, []);
    targets.get(binding.target).push(`${key(binding.property)}${binding.always ? '' : '?'}: ${VALUE_TYPES[binding.type]}`);
  }
  for (const [target, properties] of targets) lines.push(`    ${key(target)}: { ${properties.join('; ')} };`);
  lines.push('  };');
  lines.push('}');
  lines.push('');
  const names = (alias, list, what) => {
    lines.push(`/** ${what} */`);
    lines.push(`export type ${alias} = ${union(list)};`);
  };
  lines.push('export type EventName = keyof Program[\'events\'];');
  lines.push('/** One event as a host might queue it. */');
  lines.push('export type ProgramEvent = { [K in EventName]: { event: K; payload: Program[\'events\'][K] } }[EventName];');
  lines.push('export type Bindings = Program[\'bindings\'];');
  names('StateName', states.map(state => state.name), 'States, by name.');
  names('CueName', cues.map(cue => cue.name), 'Declared cues.');
  names('DecisionName', decisions.map(series => series.name), 'Decision series; a revision is `NAME@N`.');
  names('ReadingsName', readings.map(stream => stream.name), 'Reading streams; a reading is `NAME@N`.');
  names('EvidenceName', evidence, 'Declared evidence; a renewed occurrence is `NAME@N`.');
  names('CaveatName', caveats, 'Declared caveats.');
  names('ClaimName', claims, 'Declared claims.');
  lines.push('');
  lines.push('/** A session of this program: `typed<Program>(runtime.open(source))`. */');
  lines.push('export type Session = TypedSession<Program>;');
  lines.push('export type View = TypedView<Program>;');
  return `${lines.join('\n')}\n`;
}

// The session itself, unchanged. Its declared type takes the program's
// declarations, so a checker sees the program's event names, payloads and
// bindings.
export function typed(session) {
  return session;
}
