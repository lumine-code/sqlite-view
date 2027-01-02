const { CompositeDisposable, Disposable } = require("lumine");

module.exports = function createControls(view, { document, item, createIcon }) {
  const element = document.createElement("div");
  element.className = "sqlite-view-breadcrumb-controls breadcrumbs-control-row";
  element.setAttribute("role", "group");
  element.setAttribute("aria-label", "SQLite database");

  const controller = new document.defaultView.AbortController();
  const { signal } = controller;
  const subscriptions = new CompositeDisposable(new Disposable(() => controller.abort()));
  // Keep the query selection intact when running SQL with the mouse.
  element.addEventListener(
    "mousedown",
    (event) => {
      if (event.target.closest("button")) event.preventDefault();
    },
    { signal },
  );

  function button(action, title, icon, changeMode) {
    const control = document.createElement("button");
    control.type = "button";
    control.className = changeMode
      ? "breadcrumbs-toggle native-key-bindings"
      : "breadcrumbs-button native-key-bindings";
    control.dataset.action = action;
    control.setAttribute("aria-label", title);
    control.append(createIcon(icon, { set: "svg" }));
    element.append(control);
    const options = { title };
    if (changeMode) {
      const label = document.createElement("span");
      label.className = "sqlite-view-mode-label";
      label.textContent = title;
      control.append(label);
      control.addEventListener("click", changeMode, { signal });
    } else {
      const command = `sqlite-view:${action}`;
      control.addEventListener("click", () => lumine.commands.dispatch(item.element, command), {
        signal,
      });
      options.keyBindingCommand = command;
      options.keyBindingTarget =
        action === "execute-query" ? () => view.refs.queryEditor.editor.element : item.element;
    }
    subscriptions.add(lumine.tooltips.add(control, options));
    return control;
  }

  const modes = view.toolbarModes.map(([id, label, icon, svg = icon]) =>
    button(id, label, svg, () => view.setMode(id)),
  );
  const object = document.createElement("span");
  object.className = "sqlite-view-breadcrumb-object";
  element.append(object);
  const run = button("execute-query", "Run Query", "run");
  const stop = button("cancel-query", "Stop Query", "stop");
  const refresh = button("refresh", "Refresh", "reload");

  let mode, name;
  const controls = {
    element,
    update() {
      if (mode !== view.mode) {
        mode = view.mode;
        const query = mode === "query";
        object.hidden = query;
        run.hidden = stop.hidden = !query;
        refresh.classList.toggle("breadcrumbs-divider", query);
        for (const control of modes) {
          control.setAttribute("aria-pressed", String(control.dataset.action === mode));
        }
      }
      if (!object.hidden && name !== view.toolbarObjectName) {
        name = view.toolbarObjectName;
        object.textContent = object.title = name;
      }
      if (run.disabled !== view.queryRunning) run.disabled = view.queryRunning;
      if (stop.disabled !== !view.canCancel) stop.disabled = !view.canCancel;
    },
    dispose() {
      subscriptions.dispose();
      if (view.breadcrumbControls !== controls) return;
      view.breadcrumbControls = null;
      view.element.classList.remove("has-breadcrumb-controls");
    },
  };
  view.breadcrumbControls = controls;
  view.element.classList.add("has-breadcrumb-controls");
  controls.update();
  return controls;
};
