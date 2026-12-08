// Monaco on the open file's draft. Mounted for Edit mode and disposed when it unmounts, so each time Edit opens
// the editor lives in the element on screen. (CodeMirror 6 replaces Monaco in Phase 3.)
import { createEffect, on, onCleanup, onMount, type Component } from 'solid-js'
import type * as Monaco from 'monaco-editor'

export const MonacoEditor: Component<{
  value: string
  language: string
  onChange: (content: string) => void
  onSave: () => void
}> = (props) => {
  let container!: HTMLDivElement
  let editor: Monaco.editor.IStandaloneCodeEditor | undefined
  let monaco: typeof Monaco | undefined
  let disposed = false

  onMount(async () => {
    try {
      monaco = await import('monaco-editor')
    } catch (e) {
      console.error('Failed to load Monaco:', e)
      return
    }
    if (disposed) return
    editor = monaco.editor.create(container, {
      value: props.value,
      language: props.language,
      theme: 'vs-dark',
      minimap: { enabled: false },
      fontSize: 13,
      lineNumbers: 'on',
      wordWrap: 'on',
      scrollBeyondLastLine: false,
      automaticLayout: true,
      padding: { top: 8 },
      renderLineHighlight: 'line',
      overviewRulerBorder: false,
      scrollbar: { verticalScrollbarSize: 8, horizontalScrollbarSize: 8 }
    })
    editor.onDidChangeModelContent(() => props.onChange(editor!.getValue()))
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => props.onSave())
  })

  // The value changed from outside (a reload): show it, unless it is what the editor already holds.
  createEffect(
    on(
      () => props.value,
      (value) => {
        if (editor && editor.getValue() !== value) editor.setValue(value)
      },
      { defer: true }
    )
  )
  createEffect(
    on(
      () => props.language,
      (language) => {
        const model = editor?.getModel()
        if (model && monaco) monaco.editor.setModelLanguage(model, language)
      },
      { defer: true }
    )
  )

  onCleanup(() => {
    disposed = true
    editor?.dispose()
  })

  return <div ref={container} class="h-full w-full" />
}
