import { searchableProjectPicker } from './project-picker.js';

const dimensions = [ ['provider', 'Providers'], ['model', 'Models'], ['project', 'Projects'], ['harness', 'Harnesses'] ];
const measures = [ ['conversations', 'Conversations'], ['turns', 'Turns'], ['tokens', 'Total tokens'], ['inputTokens', 'Tokens in'], ['cachedInputTokens', 'Tokens cached'], ['outputTokens', 'Tokens out'], ['elapsedMs', 'Run time'], ['files', 'File changes'] ];
const colors = ['#66ad89', '#669ddd', '#d69b55', '#b887cb', '#df8275', '#75b8bd', '#b9ac58', '#a59381'];
const count = new Intl.NumberFormat();
const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });

function element(tag, text = '', className = '') {
  const node = document.createElement(tag);
  node.textContent = text;
  if (className) node.className = className;
  return node;
}
function duration(ms) {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`;
}
function summarize(rows) {
  const result = { conversations: new Set(rows.map(row => row.conversation)).size,
    turns: 0, inputTokens: null, outputTokens: null, cachedInputTokens: null, elapsedMs: null, created: 0, edited: 0, deleted: 0 };
  rows.forEach(row => Object.keys(result).forEach(field => {
    if (field !== 'conversations' && Number.isFinite(row[field])) result[field] = (result[field] ?? 0) + row[field];
  }));
  result.tokens = result.inputTokens === null && result.outputTokens === null ? null : (result.inputTokens ?? 0) + (result.outputTokens ?? 0);
  result.files = result.created + result.edited + result.deleted;
  return result;
}
function matches(row, filters, except) {
  return [...filters].every(([dimension, value]) => dimension === except || row[dimension] === value);
}
function chartGroups(rows, dimension, label, measure) {
  const groups = new Map();
  rows.forEach(row => {
    const key = row[dimension];
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  });
  return [...groups].map(([key, group]) => ({ key, label: label(dimension, key), value: summarize(group)[measure] }))
    .sort((a, b) => (b.value ?? -1) - (a.value ?? -1) || a.label.localeCompare(b.label));
}
function format(value, measure, short = false) {
  if (value === null) return '—';
  return measure === 'elapsedMs' ? duration(value) : (short ? compact : count).format(value);
}
function svgNode(tag, attrs) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  Object.entries(attrs).forEach(([name, value]) => node.setAttribute(name, value));
  return node;
}
function filterButton(group, dimension, active, measure, onSelect, isBar, max, color) {
  const button = element('button', '', 'metrics-chart-button');
  button.dataset.dimension = dimension;
  button.setAttribute('aria-pressed', active);
  button.title = `${group.key ?? group.label} · ${format(group.value, measure)}`;
  button.onclick = () => onSelect(dimension, group.key, true);
  const label = element('span', group.label, 'metrics-group-label');
  if (isBar) {
    const bar = element('span', '', 'metrics-bar');
    bar.style.setProperty('--bar', `${max ? (group.value ?? 0) / max * 100 : 0}%`);
    bar.style.setProperty('--series', color);
    button.append(bar);
  } else {
    const dot = element('span', '', 'metrics-dot');
    dot.style.background = color;
    button.append(dot);
  }
  button.append(label, element('span', format(group.value, measure, true), 'metrics-group-value'));
  return button;
}
function chart(dimension, title, groups, filters, measure, onSelect) {
  const card = element('section', '', `metrics-chart metrics-${dimension}`);
  card.append(element('h3', title));
  if (!groups.length) {
    card.append(element('p', 'No matching activity.', 'metrics-muted'));
    return card;
  }
  const ring = dimension === 'provider';
  const list = element('div', '', 'metrics-chart-list');
  const active = group => filters.has(dimension) && filters.get(dimension) === group.key;
  const max = groups[0].value ?? 0;
  groups.forEach((group, index) => list.append(filterButton(group, dimension, active(group), measure, onSelect,
    !ring, max, ring ? colors[index % colors.length] : (dimension === 'model' ? 'var(--info)' : 'var(--accent)'))));
  if (ring) {
    const svg = svgNode('svg', { viewBox: '0 0 140 140', 'aria-hidden': 'true' });
    const circle = attrs => svgNode('circle', { cx: 70, cy: 70, r: 53, fill: 'none', 'stroke-width': 20, ...attrs });
    svg.append(circle({ stroke: 'var(--line)' }));
    const sum = groups.reduce((total, group) => total + (group.value ?? 0), 0);
    let offset = 0;
    groups.forEach((group, index) => {
      const portion = sum ? (group.value ?? 0) / sum * 100 : 0;
      if (!portion) return;
      const segment = circle({ pathLength: 100, stroke: colors[index % colors.length],
        'stroke-dasharray': `${portion} ${100 - portion}`, 'stroke-dashoffset': -offset, transform: 'rotate(-90 70 70)',
        opacity: !filters.has(dimension) || active(group) ? 1 : 0.25, class: 'metrics-segment' });
      segment.append(svgNode('title', {}));
      segment.firstChild.textContent = `${group.label} · ${format(group.value, measure)}`;
      segment.addEventListener('click', () => onSelect(dimension, group.key));
      svg.append(segment);
      offset += portion;
    });
    const center = svgNode('text', { x: 70, y: 70, 'text-anchor': 'middle', 'dominant-baseline': 'central' });
    center.textContent = groups.length;
    svg.append(center);
    card.append(svg);
  }
  card.append(list);
  return card;
}

export function usageMetricsView(rows, providers, names = {}) {
  const root = element('div', '', 'usage-metrics');
  const filters = new Map();
  const providerNames = new Map(providers.map(provider => [provider.id, provider.label]));
  const projectName = value => names[value] || value.split(/[\\/]/).filter(Boolean).at(-1) || value;
  const projectNames = new Map();
  const projects = [...new Set(rows.map(row => row.project))];
  projects.filter(project => project !== null).forEach(project => {
    const name = projectName(project);
    projectNames.set(name, (projectNames.get(name) ?? 0) + 1);
  });
  const label = (dimension, value) => {
    if (value === null) return 'Unattributed';
    if (dimension === 'provider') return providerNames.get(value) ?? (value === 'compatible' ? 'OpenAI-compatible' : value);
    if (dimension !== 'project') return value;
    const name = projectName(value);
    return projectNames.get(name) > 1 ? `${name} (${value})` : name;
  };
  const toolbar = element('div', '', 'metrics-toolbar');
  const selector = element('select');
  selector.setAttribute('aria-label', 'Chart measure');
  measures.forEach(([value, title]) => selector.add(new Option(title, value)));
  const measureLabel = element('label', 'Chart measure ');
  measureLabel.append(selector);
  const projectPicker = searchableProjectPicker({ label: 'Filter metrics by project', onChange: value => {
    if (value === '') filters.delete('project');
    else filters.set('project', value);
    render();
  } });
  projectPicker.setProjects(projects.map(value => ({ value, name: value === null ? 'Unattributed' : projectName(value), folder: value }))
    .sort((a, b) => a.name.localeCompare(b.name)));
  const reset = element('button', 'Clear filters');
  reset.onclick = () => { filters.clear(); render(); selector.focus(); };
  toolbar.append(element('span', 'ALL SAVED HISTORY', 'metrics-kicker'), measureLabel, projectPicker.element, reset);
  const selections = element('div', '', 'metrics-filters');
  selections.setAttribute('aria-live', 'polite');
  const totals = element('dl', '', 'metrics-totals');
  const charts = element('div', '', 'metrics-charts');
  root.append(toolbar, selections, totals, charts, element('p',
    'Conversations are counted once in the totals but can appear in more than one provider or model. Run time sums active agent execution only (skipping legacy/imported logs without active run time). Cached tokens are shown where reported by the provider. File counts are recorded change events; added and created mean the same thing.', 'metrics-footnote'));
  function select(dimension, value, restoreFocus) {
    const buttons = [...charts.querySelectorAll(`[data-dimension="${dimension}"]`)];
    const index = buttons.indexOf(document.activeElement);
    if (filters.has(dimension) && filters.get(dimension) === value) filters.delete(dimension);
    else filters.set(dimension, value);
    render();
    if (restoreFocus) (charts.querySelectorAll(`[data-dimension="${dimension}"]`)[index] ?? selector).focus();
  }
  function render() {
    const measure = selector.value;
    projectPicker.setValue(filters.has('project') ? filters.get('project') : '');
    const filtered = rows.filter(row => matches(row, filters));
    const stats = summarize(filtered);
    reset.disabled = !filters.size;
    selections.textContent = filters.size
      ? [...filters].map(([dimension, value]) => `${dimension}: ${label(dimension, value)}`).join(' / ')
      : 'Click a slice or bar to filter. Click it again to clear.';
    totals.replaceChildren(...[
      ['Conversations', 'conversations'], ['Turns', 'turns'], ['Tokens in', 'inputTokens'], ['Tokens cached', 'cachedInputTokens'],
      ['Tokens out', 'outputTokens'], ['Run time', 'elapsedMs'], ['Files added / created', 'created'], ['Files edited', 'edited'], ['Files deleted', 'deleted']
    ].map(([title, field]) => {
      const tile = element('div');
      tile.append(element('dt', title), element('dd', format(stats[field], field)));
      return tile;
    }));
    charts.replaceChildren(...dimensions.map(([dimension, title]) => chart(dimension, title,
      chartGroups(rows.filter(row => matches(row, filters, dimension)), dimension, label, measure), filters, measure, select)));
  }
  selector.onchange = render;
  render();
  if (!rows.length) root.prepend(element('p', 'No saved conversation activity yet.', 'metrics-muted'));
  return root;
}
