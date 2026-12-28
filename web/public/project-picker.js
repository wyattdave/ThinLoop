let nextPickerId = 0;

export function projectMatches(name, folder, query) {
  return name.toLowerCase().includes(query) || folder.toLowerCase().includes(query);
}

export function searchableProjectPicker({ label, onChange }) {
  const root = document.createElement('div');
  root.className = 'searchableProjectPicker';
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'projectPickerTrigger';
  trigger.setAttribute('aria-expanded', 'false');
  const caption = document.createElement('span');
  trigger.append(caption);

  const panel = document.createElement('div');
  panel.className = 'projectPickerPanel';
  panel.id = `projectPicker-${++nextPickerId}`;
  panel.popover = 'manual';
  trigger.setAttribute('aria-controls', panel.id);
  const search = document.createElement('input');
  search.type = 'search';
  search.placeholder = 'Filter by name or folder…';
  search.setAttribute('aria-label', 'Filter projects by name or folder');
  const list = document.createElement('div');
  list.className = 'projectList';
  panel.append(search, list);
  root.append(trigger, panel);

  const allProjects = { value: '', name: 'All projects' };
  let projects = [];
  let value = '';
  function setValue(nextValue) {
    const selected = projects.find(project => project.value === nextValue) ?? allProjects;
    value = selected.value;
    caption.textContent = selected.name;
    trigger.title = selected.folder || selected.name;
    trigger.setAttribute('aria-label', `${label}: ${selected.name}`);
    if (panel.matches(':popover-open')) renderOptions();
  }
  function close() {
    panel.hidePopover();
    trigger.setAttribute('aria-expanded', 'false');
    trigger.focus();
  }
  function select(project) {
    const changed = value !== project.value;
    close();
    setValue(project.value);
    if (changed) onChange(value);
  }
  function renderOptions() {
    const query = search.value.trim().toLowerCase();
    const matches = projects.filter(project => projectMatches(project.name, project.folder ?? '', query));
    const options = [allProjects, ...matches].map(project => {
      const option = document.createElement('button');
      option.type = 'button';
      option.className = 'projectOption';
      option.setAttribute('aria-current', String(project.value === value));
      const name = document.createElement('strong');
      name.textContent = project.name;
      option.append(name);
      if (project.folder) {
        const folder = document.createElement('small');
        folder.textContent = folder.title = project.folder;
        option.append(folder);
      }
      option.onclick = () => select(project);
      return option;
    });
    if (!matches.length) {
      const empty = document.createElement('p');
      empty.className = 'empty';
      empty.textContent = projects.length ? 'No projects match that filter.' : 'No projects available.';
      options.push(empty);
    }
    list.replaceChildren(...options);
    list.scrollTop = 0;
  }
  function setProjects(nextProjects) {
    if (projects.length === nextProjects.length && projects.every((project, index) => {
      const next = nextProjects[index];
      return project.value === next.value && project.name === next.name && project.folder === next.folder;
    })) return;
    projects = nextProjects;
    setValue(value);
  }

  trigger.onclick = () => {
    if (panel.matches(':popover-open')) { close(); return; }
    search.value = '';
    renderOptions();
    panel.showPopover({ source: trigger });
    trigger.setAttribute('aria-expanded', 'true');
    search.focus();
  };
  panel.addEventListener('toggle', () => trigger.setAttribute('aria-expanded', String(panel.matches(':popover-open'))));
  search.oninput = renderOptions;
  root.onkeydown = event => {
    if (!panel.matches(':popover-open') || event.isComposing) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === 'Enter') {
      const option = event.target === search ? (search.value.trim() ? list.querySelector('button:nth-child(2)') : null) :
        event.target.closest('.projectOption');
      if (option) { event.preventDefault(); option.click(); }
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const options = [...list.querySelectorAll('button')];
      const index = options.indexOf(event.target);
      const next = event.key === 'ArrowUp' ? Math.max(0, index - 1) : Math.min(options.length - 1, index + 1);
      event.preventDefault();
      // While typing, skip the always-available reset when moving to a match.
      (options[index < 0 && search.value.trim() && options.length > 1 ? 1 : next]).focus();
    }
  };
  setValue('');
  return { element: root, get value() { return value; }, setValue, setProjects };
}
