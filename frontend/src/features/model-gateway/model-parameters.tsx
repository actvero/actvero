import { useEffect, useState } from 'react'
import { FormProvider, useForm, useWatch } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { Button } from '@/components/ui/button'
import { FieldDescription, FieldGroup } from '@/components/ui/field'
import { LoadingState, RequestError } from '@/components/request-state'
import type { ReferenceModel } from '@/features/model-catalog/reference-models'
import { useGateway } from './api'
import { ModelReferencePicker } from './model-reference-picker'
import type { ReferencePricingDraft } from './reference-pricing'
import {
  parameterInput,
  parameterSchema,
  parameterValues,
  type Parameters,
  type ParameterValues,
} from './terminal-parameter-form'
import { TerminalParameters } from './terminal-parameters'

export type ParameterDraftState = {
  draft: Record<string, unknown>
  dirty: boolean
  valid: boolean
}
type SavedParameters = Partial<Parameters> & {
  version?: number
  reference_model?: string
  updated_at?: string
  source?: Record<string, string>
}

type EditorControls = {
  onChange: (state: ParameterDraftState) => void
  referenceOpen?: boolean
  closeReference?: () => void
  restoreReferenceFocus?: () => void
  pricingDirty?: boolean
  onReferencePricing?: (draft: ReferencePricingDraft) => void
}

const parametersPath = (model: string) =>
  '/parameters?include_reference=false&model=' + encodeURIComponent(model)

const editorValues = (saved: SavedParameters) =>
  parameterValues({
    ...saved,
    capability_mode: 'manual',
    chat_policy: undefined,
  })

const referenceSource = (reference: ReferenceModel) => ({
  provider: 'models.dev',
  model: reference.model_id,
  reference_provider: reference.provider,
})

export function ModelParameters({
  model,
  ...controls
}: { model: string } & EditorControls) {
  const query = useGateway<SavedParameters>(parametersPath(model), !!model)
  if (!model) return null
  if (query.isPending) return <LoadingState />
  if (query.error)
    return (
      <RequestError error={query.error} retry={() => void query.refetch()} />
    )
  return (
    <ParameterEditor
      key={model}
      model={model}
      saved={query.data}
      {...controls}
    />
  )
}

function ParameterEditor({
  model,
  saved,
  onChange,
  referenceOpen,
  closeReference,
  restoreReferenceFocus,
  pricingDirty,
  onReferencePricing,
}: { model: string; saved: SavedParameters } & EditorControls) {
  const [baseline] = useState(saved)
  const [source, setSource] = useState(baseline.source ?? {})
  const form = useForm({
    resolver: zodResolver(parameterSchema),
    mode: 'onChange',
    defaultValues: editorValues(baseline),
  })
  const values = useWatch({ control: form.control })
  const dirty =
    form.formState.isDirty ||
    JSON.stringify(source) !== JSON.stringify(baseline.source ?? {})
  const draft = {
    ...parameterInput(form.getValues()),
    version: baseline.version ?? 0,
    reference_model: baseline.reference_model ?? '',
    source,
  }
  delete (draft as Partial<Parameters>).chat_policy
  const serialized = JSON.stringify(draft)
  const valid = parameterSchema.safeParse(values).success
  useEffect(() => {
    onChange({ draft: JSON.parse(serialized), dirty, valid })
  }, [serialized, dirty, valid, onChange])

  function applyParameters(
    changes: Partial<ParameterValues>,
    reference: ReferenceModel
  ) {
    for (const key of [
      'context_window',
      'max_output',
      'capabilities',
      'reasoning',
    ] as const) {
      const value = changes[key]
      if (value !== undefined)
        form.setValue(key, value, { shouldDirty: true, shouldValidate: true })
    }
    setSource(referenceSource(reference))
  }

  return (
    <FormProvider {...form}>
      <FieldGroup>
        <TerminalParameters />
        {referenceOpen && closeReference && (
          <ModelReferencePicker
            model={model}
            initialSearch={source.model || model}
            current={form.getValues()}
            close={closeReference}
            restoreFocus={restoreReferenceFocus}
            pricingDirty={pricingDirty}
            onParameters={applyParameters}
            onPricing={onReferencePricing}
          />
        )}
        {(source.provider || saved.updated_at) && (
          <FieldDescription>
            {[
              source.provider
                ? [
                    `来源：${source.provider}`,
                    source.reference_provider,
                    source.model,
                  ]
                    .filter(Boolean)
                    .join(' / ')
                : '',
              saved.updated_at
                ? `更新于 ${new Date(saved.updated_at).toLocaleString()}`
                : '',
            ]
              .filter(Boolean)
              .join(' · ')}
          </FieldDescription>
        )}
        {Object.keys(form.formState.errors).length > 0 && (
          <Button
            type='button'
            variant='link'
            onClick={() => void form.trigger()}
          >
            请核对上方参数
          </Button>
        )}
      </FieldGroup>
    </FormProvider>
  )
}
