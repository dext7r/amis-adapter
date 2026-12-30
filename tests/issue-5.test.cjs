'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const compiler = require('vue-template-compiler');
const parser = require('@babel/parser');
const Vue = require('vue');
const ReactDOM = require('react-dom');
const vuera = require('vuera');

const SFC_PATH = path.resolve(__dirname, '../examples/vue-editor2.7/src/components/AmisEditor.vue');
const sourceFile = fs.readFileSync(SFC_PATH, 'utf8');
const sfc = compiler.parseComponent(sourceFile, { filename: SFC_PATH });
const compiledTemplate = compiler.compile(sfc.template.content, { filename: SFC_PATH });
const render = new Function(compiledTemplate.render);
const staticRenderFns = compiledTemplate.staticRenderFns.map((code) => new Function(code));

// External AMIS UI/theme modules are the only business-external imports replaced by
// lightweight boundary doubles. `vuera` is the real installed package (0.2.7).
function EditorStub() {
  return null;
}
EditorStub.displayName = 'Editor';
const themeConfigStub = { __boundaryThemeStub: true };
const themeCalls = { setDefaultTheme: [], setThemeConfig: [] };
const virtualModules = {
  'amis-editor-core': {
    setThemeConfig(value) {
      themeCalls.setThemeConfig.push(value);
    },
  },
  amis: {
    setDefaultTheme(value) {
      themeCalls.setDefaultTheme.push(value);
    },
  },
  'amis-theme-editor-helper/lib/systemTheme/cxd': { default: themeConfigStub },
  'amis-editor': { Editor: EditorStub },
  vuera,
};

// Rewrite only the ES import / export-default syntax nodes. The exported options
// object literal (data, props, mounted, methods) is sliced verbatim from AmisEditor.vue.
function loadRealScriptOptions(scriptText, filename) {
  const ast = parser.parse(scriptText, { sourceType: 'module', sourceFilename: filename });
  let transformed = '';
  let cursor = 0;
  for (const node of ast.program.body) {
    transformed += scriptText.slice(cursor, node.start);
    if (node.type === 'ImportDeclaration') {
      const specifierList = [];
      const namedBindings = [];
      for (const spec of node.specifiers) {
        if (spec.type === 'ImportDefaultSpecifier') {
          specifierList.push(`const ${spec.local.name} = __loadModule(${JSON.stringify(node.source.value)}).default;`);
        } else if (spec.type === 'ImportSpecifier') {
          namedBindings.push(
            spec.imported.name === spec.local.name
              ? spec.imported.name
              : `${spec.imported.name}: ${spec.local.name}`
          );
        } else {
          throw new Error(`Unsupported import specifier ${spec.type}`);
        }
      }
      if (namedBindings.length > 0) {
        specifierList.push(
          `const { ${namedBindings.join(', ')} } = __loadModule(${JSON.stringify(node.source.value)});`
        );
      }
      transformed += specifierList.join(' ');
    } else if (node.type === 'ExportDefaultDeclaration') {
      transformed += `module.exports = ${scriptText.slice(node.declaration.start, node.declaration.end)};`;
    } else {
      transformed += scriptText.slice(node.start, node.end);
    }
    cursor = node.end;
  }
  transformed += scriptText.slice(cursor);

  const mod = { exports: {} };
  const loadModule = (request) => {
    if (Object.prototype.hasOwnProperty.call(virtualModules, request)) {
      return virtualModules[request];
    }
    if (/\.(css|scss)$/.test(request) || request === 'amis/sdk/sdk.js') {
      return {};
    }
    throw new Error(`Unexpected unmapped import: ${request}`);
  };
  const factory = new Function('module', 'exports', '__loadModule', transformed);
  factory(mod, mod.exports, loadModule);
  return mod.exports;
}

const scriptOptions = loadRealScriptOptions(sfc.script.content, SFC_PATH);
const ComponentOptions = Object.assign({}, scriptOptions, { render, staticRenderFns });
const AmisEditorCtor = Vue.extend(ComponentOptions);

// Offscreen boundary for Vue's DOM patcher: create a real Vue 2.7 instance, run its
// real _render() and its real merged `mounted` hooks, without touching DOM nodeOps.
function runMountedOffscreen(vm) {
  vm._isMounted = true;
  const vnode = vm._render();
  for (const hook of vm.$options.mounted || []) {
    hook.call(vm);
  }
  return vm._render() || vnode;
}

// Mirrors Vue's own createComponentInstanceForVnode (vue.runtime.common.dev.js:4490):
// real Ctor, real _parentVnode (with propsData/listeners extracted by real createComponent).
function instantiateChildOffscreen(childVnode, parentVm) {
  return new childVnode.componentOptions.Ctor({
    _isComponent: true,
    _parentVnode: childVnode,
    parent: parentVm,
  });
}

// Execute the real vuera chain:
// AmisEditor render vnode -> ReactInVue instance/render -> ReactWrapper instance/mounted
// -> real React.createElement + stubbed ReactDOM.render boundary -> real inner React
// component instance/render -> props passed to AMIS's React Editor component.
function runVueraChainFromWrapperVnode(reactWrapperVnode, parentVm) {
  const reactWrapperVm = instantiateChildOffscreen(reactWrapperVnode, parentVm);
  const renderedCalls = [];
  const originalRender = ReactDOM.render;
  ReactDOM.render = (element, container) => {
    renderedCalls.push({ element, container });
    return null;
  };
  try {
    // Stand-in only for the div ref normally assigned by ReactWrapper's DOM render.
    reactWrapperVm.$refs = { react: { offscreenVueraContainer: true } };
    for (const hook of reactWrapperVm.$options.mounted || []) {
      hook.call(reactWrapperVm);
    }
  } finally {
    ReactDOM.render = originalRender;
  }
  assert.strictEqual(renderedCalls.length, 1, 'vuera ReactWrapper.mounted should render React once');
  const containerElement = renderedCalls[0].element;
  const innerReactInstance = new containerElement.type(containerElement.props);
  const amisReactElement = innerReactInstance.render();
  assert.strictEqual(amisReactElement.type, EditorStub, 'final React element must target AMIS Editor');
  return { reactWrapperVm, amisReactElement, props: amisReactElement.props };
}

function createEditorHarness(propsData) {
  const vm = new AmisEditorCtor({ propsData });
  const rootVnode = runMountedOffscreen(vm);
  const sdkVnode = rootVnode.children[0];
  const reactInVueVm = instantiateChildOffscreen(sdkVnode, vm);
  const reactWrapperVnode = reactInVueVm._render();
  return { vm, sdkVnode, reactInVueVm, reactWrapperVnode };
}

test('vuera real ReactInVue/ReactWrapper merge order and props plumbing', { concurrency: false }, () => {
  assert.deepStrictEqual(vuera.ReactInVue(EditorStub).props, ['passedProps']);
  assert.deepStrictEqual(vuera.ReactWrapper.props, ['component', 'passedProps']);

  const fromPassed = () => {};
  const onEventArgs = [];
  const fromListener = (...args) => onEventArgs.push(args);
  const collisionListenerArgs = [];
  const listenerCollision = (...args) => collisionListenerArgs.push(args);
  const parentVm = new Vue({
    render(h) {
      return h(vuera.ReactWrapper, {
        props: {
          component: EditorStub,
          passedProps: { onChange: fromPassed, collision: 'from-passed', onlyPassed: 7 },
        },
        attrs: { collision: 'from-attrs', fromAttrs: 'attr-value' },
        on: { collision: listenerCollision, onEvent: fromListener },
      });
    },
  });
  const parentVnode = parentVm._render();
  const result = runVueraChainFromWrapperVnode(parentVnode, parentVm);
  const props = result.props;
  assert.strictEqual(props.onChange, fromPassed);
  assert.strictEqual(props.onlyPassed, 7);
  assert.strictEqual(props.fromAttrs, 'attr-value');
  // Vue's updateListeners wraps $listeners functions in invoker objects in place
  // (vue.runtime.common.dev.js:1762). Assert exact $listeners identity and real call-through.
  assert.strictEqual(typeof props.onEvent, 'function');
  assert.strictEqual(props.onEvent, result.reactWrapperVm.$listeners.onEvent);
  props.onEvent('payload-from-listener');
  assert.deepStrictEqual(onEventArgs, [['payload-from-listener']]);
  // Line 354 of dist/vuera.cjs.js spreads passedProps, then $attrs, then $listeners.
  assert.strictEqual(props.collision, result.reactWrapperVm.$listeners.collision);
  props.collision('collision-arg');
  assert.deepStrictEqual(collisionListenerArgs, [['collision-arg']]);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(props, 'passedProps'), false);
});

test('real SFC script lifecycle, methods and non-event props survive offscreen chain', { concurrency: false }, () => {
  assert.deepStrictEqual(compiledTemplate.errors, []);
  assert.ok(themeCalls.setDefaultTheme.includes('cxd'));
  assert.ok(themeCalls.setThemeConfig.includes(themeConfigStub));

  const initialSchema = { type: 'page', body: [{ type: 'tpl', tpl: '初始内容' }] };
  const plugins = [{ pluginName: 'stub-plugin' }];
  const { vm, reactInVueVm, reactWrapperVnode } = createEditorHarness({
    value: initialSchema,
    theme: 'custom-theme',
    className: 'custom-cls',
    isPreview: true,
    isMobile: true,
    showCustomRenderersPanel: true,
    plugins,
  });
  // Real mounted() assigns this.value to this.schema.
  assert.strictEqual(vm.schema, initialSchema);
  assert.strictEqual(vm.getSchema(), initialSchema);

  const viaSetSchema = { type: 'page', body: [] };
  vm.setSchema(viaSetSchema);
  assert.strictEqual(vm.getSchema(), viaSetSchema);
  vm.setSchema(initialSchema);
  assert.strictEqual(vm.getSchema(), initialSchema);

  // Non-event attributes flow through $attrs unchanged into the final AMIS props.
  const chain = runVueraChainFromWrapperVnode(reactWrapperVnode, reactInVueVm);
  const props = chain.props;
  assert.strictEqual(props.id, 'editorName');
  assert.strictEqual(props.theme, 'custom-theme');
  assert.strictEqual(props['class-name'], 'custom-cls');
  assert.strictEqual(props.preview, true);
  assert.strictEqual(props['is-mobile'], true);
  assert.strictEqual(props.value, vm.schema);
  assert.strictEqual(props.plugins, plugins);
  assert.strictEqual(props['show-custom-renderers-panel'], true);
});

test('template passes callbacks to ReactInVue $props.passedProps, not $attrs', { concurrency: false }, () => {
  const { vm, reactInVueVm } = createEditorHarness({ value: { type: 'page' } });
  const passedProps = reactInVueVm.$props.passedProps;
  assert.ok(passedProps && typeof passedProps === 'object', 'passedProps must reach $props.passedProps');
  assert.strictEqual(typeof passedProps.onChange, 'function');
  assert.strictEqual(typeof passedProps.onPreview, 'function');
  assert.strictEqual(typeof passedProps.onSave, 'function');
  // Must be the real bound methods on AmisEditor.vue, never replacement callbacks.
  assert.strictEqual(passedProps.onChange, vm.onChange);
  assert.strictEqual(passedProps.onPreview, vm.onPreview);
  assert.strictEqual(passedProps.onSave, vm.onSave);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(reactInVueVm.$attrs, 'passed-props'), false);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(reactInVueVm.$attrs, 'passedProps'), false);
});

test('final AMIS React props have camelCase callbacks and no hyphenated listener keys', { concurrency: false }, () => {
  const { reactWrapperVnode, reactInVueVm } = createEditorHarness({ value: { type: 'page' } });
  const { props } = runVueraChainFromWrapperVnode(reactWrapperVnode, reactInVueVm);
  assert.strictEqual(typeof props.onChange, 'function');
  assert.strictEqual(typeof props.onPreview, 'function');
  assert.strictEqual(typeof props.onSave, 'function');
  assert.strictEqual(Object.prototype.hasOwnProperty.call(props, 'on-change'), false);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(props, 'on-preview'), false);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(props, 'on-save'), false);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(props, 'passedProps'), false);
});

test('invoking AMIS props.onChange runs real onChange, updates schema and emits change', { concurrency: false }, async () => {
  const initialSchema = { type: 'page', body: [] };
  const { vm, reactInVueVm, reactWrapperVnode } = createEditorHarness({ value: initialSchema });
  const { props } = runVueraChainFromWrapperVnode(reactWrapperVnode, reactInVueVm);

  const emitted = [];
  vm.$on('change', (payload) => emitted.push(payload));
  const nextSchema = { type: 'page', title: '更新', body: [{ type: 'tpl', tpl: '中文' }] };

  // Before the fix this line throws TypeError: props.onChange is not a function.
  props.onChange(nextSchema);

  assert.strictEqual(vm.schema, nextSchema);
  assert.strictEqual(vm.getSchema(), nextSchema);
  assert.deepStrictEqual(emitted, [nextSchema]);

  await vm.$nextTick();
  const rerendered = vm._render();
  assert.strictEqual(rerendered.children[0].data.attrs.value, nextSchema);
});

test('invoking AMIS props.onPreview and props.onSave runs real handlers and side effects', { concurrency: false }, () => {
  const initialSchema = { type: 'page', body: [{ type: 'tpl', tpl: '保持不变' }] };
  const { vm, reactInVueVm, reactWrapperVnode } = createEditorHarness({ value: initialSchema });
  const { props } = runVueraChainFromWrapperVnode(reactWrapperVnode, reactInVueVm);

  const previewEvents = [];
  const saveEvents = [];
  const logged = [];
  vm.$on('onPreview', (payload) => previewEvents.push(payload));
  vm.$on('onSave', (payload) => saveEvents.push(payload));

  const previewPayload = { type: 'page', preview: true };
  const savePayload = { type: 'page', savedAt: 1 };

  // Capture the real methods' console.log side effect without polluting test stdout.
  const originalLog = console.log;
  console.log = (...args) => {
    logged.push(args);
  };
  try {
    props.onPreview(previewPayload);
    props.onSave(savePayload);
  } finally {
    console.log = originalLog;
  }

  assert.deepStrictEqual(previewEvents, [previewPayload]);
  assert.deepStrictEqual(saveEvents, [savePayload]);
  assert.deepStrictEqual(logged, [[previewPayload], [savePayload]]);
  assert.strictEqual(vm.schema, initialSchema);
});
