// The request can finish a frame before the table and its controls update.
module.exports = function dataPageReady(component) {
  const grid = component?.refs?.dataGrid;
  return Boolean(
    component?.currentPage &&
    !component.loading &&
    grid?.props?.dataKey === `data:${component.dataKey}` &&
    grid.element.getAttribute("aria-busy") === "false" &&
    component.refs.sortColumn?.disabled === false,
  );
};
