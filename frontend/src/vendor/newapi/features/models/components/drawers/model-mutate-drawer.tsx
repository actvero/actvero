/*
Copyright (C) 2023-2026 QuantumNous

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as
published by the Free Software Foundation, either version 3 of the
License, or (at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.

For commercial licensing, please contact support@quantumnous.com
*/
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { useForm } from 'react-hook-form'
import { zodResolver } from '@hookform/resolvers/zod'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ConfirmDialog } from '@newapi/components/confirm-dialog'
import {
  SideDrawerSection,
  sideDrawerContentClassName,
  sideDrawerFooterClassName,
  sideDrawerFormClassName,
  sideDrawerHeaderClassName,
  sideDrawerSwitchItemClassName,
} from '@newapi/components/drawer-layout'
import { ErrorState } from '@newapi/components/error-state'
import { JsonEditor } from '@newapi/components/json-editor'
import { LoadingState } from '@newapi/components/loading-state'
import { LobeIconField } from '@newapi/components/lobe-icon-field'
import { TagInput } from '@newapi/components/tag-input'
import { Alert, AlertDescription } from '@newapi/components/ui/alert'
import { Button } from '@newapi/components/ui/button'
import { Combobox } from '@newapi/components/ui/combobox'
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@newapi/components/ui/form'
import { Input } from '@newapi/components/ui/input'
import { Label } from '@newapi/components/ui/label'
import { RadioGroup, RadioGroupItem } from '@newapi/components/ui/radio-group'
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@newapi/components/ui/sheet'
import { Switch } from '@newapi/components/ui/switch'
import { Tabs, TabsList, TabsTrigger } from '@newapi/components/ui/tabs'
import {
  invalidateModelPricing,
  saveModelPricing,
} from '@newapi/features/model-pricing/api'
import {
  ModelPricingPanel,
  type PricingDraftHandle,
} from '@newapi/features/model-pricing/model-pricing-panel'
import {
  requireServerSuccess,
  createServerError,
  getServerErrorMessage,
} from '@newapi/lib/server-error-message'
import { ChevronLeft, Download } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Field, FieldLabel } from '@/components/ui/field'
import type {
  MappingControls,
  MappingDraftHandle,
} from '@/features/model-gateway/mappings'
import type {
  AccessControls,
  AccessDraftHandle,
} from '@/features/model-gateway/publication'
import type { ReferencePricingDraft } from '@/features/model-gateway/reference-pricing'
import { createModel, updateModel, getModel, getVendors } from '../../api'
import { getNameRuleOptions, ENDPOINT_TEMPLATES } from '../../constants'
import { modelsQueryKeys, vendorsQueryKeys } from '../../lib'
import {
  modelFormSchema,
  MODEL_FORM_DEFAULT_VALUES,
  transformModelToFormDefaults,
  transformFormDataToModelPayload,
  type ModelFormValues,
} from '../../lib/model-form'
import type { Model } from '../../types'
import { ModelConnections } from '../model-connections'

export type ModelParameterControls = {
  onChange: (state: {
    draft: Record<string, unknown>
    dirty: boolean
    valid: boolean
  }) => void
  referenceOpen: boolean
  closeReference: () => void
  restoreReferenceFocus: () => void
  pricingDirty: boolean
  onReferencePricing?: (draft: ReferencePricingDraft) => void
}

export function ModelMutateDrawer(props: {
  open: boolean
  onOpenChange: (open: boolean) => void
  currentRow?: Model | null
  initialSection?: 'metadata' | 'pricing' | 'access'
  renderParameters?: (
    model: string,
    controls: ModelParameterControls
  ) => ReactNode
  renderAccess?: (model: string, controls: AccessControls) => ReactNode
  renderMappings?: (model: string, controls: MappingControls) => ReactNode
}) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const formId = useId()
  const currentRow = props.currentRow
  const isEditing = Boolean(currentRow?.id)
  const priceEditor = useRef<PricingDraftHandle>(null)
  const accessEditor = useRef<AccessDraftHandle>(null)
  const mappingsEditor = useRef<MappingDraftHandle>(null)
  const [mappingsDirty, setMappingsDirty] = useState(false)
  const [mappingsVisited, setMappingsVisited] = useState(false)
  const [section, setSection] = useState<string>(
    props.initialSection ?? 'metadata'
  )
  const [parameterState, setParameterState] = useState<{
    draft: Record<string, unknown>
    dirty: boolean
    valid: boolean
  }>()
  const [pricingName, setPricingName] = useState('')
  const [pricingVisited, setPricingVisited] = useState(
    props.initialSection === 'pricing'
  )
  const [pricingDirty, setPricingDirty] = useState(false)
  const [pricingRevision, setPricingRevision] = useState(0)
  const [referenceOpen, setReferenceOpen] = useState(false)
  const [referencePricing, setReferencePricing] =
    useState<ReferencePricingDraft>()
  const referenceButton = useRef<HTMLButtonElement>(null)
  const [accessDirty, setAccessDirty] = useState(false)
  const [accessVisited, setAccessVisited] = useState(
    props.initialSection === 'access'
  )
  const [pendingPricingName, setPendingPricingName] = useState<string | null>(
    null
  )
  const [closeConfirm, setCloseConfirm] = useState(false)
  const loadedKey = useRef('')
  const loadedRevision = useRef<string | undefined>(undefined)
  const form = useForm({
    resolver: zodResolver(modelFormSchema),
    defaultValues: MODEL_FORM_DEFAULT_VALUES,
  })
  const vendorsQuery = useQuery({
    queryKey: vendorsQueryKeys.list(),
    queryFn: async () =>
      requireServerSuccess(await getVendors({ page_size: 1000 })),
    enabled: props.open,
  })
  const vendors = vendorsQuery.data?.data?.items ?? []
  const selectedVendor = vendors.find(
    (vendor) => vendor.id === form.watch('vendor_id')
  )
  const modelQuery = useQuery({
    queryKey: modelsQueryKeys.detail(currentRow?.id ?? 0),
    queryFn: async () => {
      if (!currentRow?.id) throw new Error(t('Model ID is required'))
      const response = await getModel(currentRow.id)
      if (!response.success || !response.data) {
        throw createServerError(response, t('Failed to load model'))
      }
      return response.data
    },
    enabled: props.open && isEditing,
  })
  const modelName = form.watch('model_name')
  const nameRule = form.watch('name_rule')
  const savedModel = modelQuery.data ?? currentRow
  const targetName = currentRow?.model_name || modelName.trim()
  const targetRule = currentRow?.name_rule ?? nameRule
  const hasModelName = !!targetName
  const metadataDirty = form.formState.isDirty
  const scopedDirty = !!(
    pricingDirty ||
    referencePricing ||
    mappingsDirty ||
    accessDirty ||
    parameterState?.dirty
  )

  useEffect(() => {
    if (!props.open) return
    setParameterState(undefined)
    setSection(props.initialSection ?? 'metadata')
    setPricingVisited(props.initialSection === 'pricing')
    setPricingName('')
    setPricingDirty(false)
    setReferenceOpen(false)
    setReferencePricing(undefined)
    setAccessDirty(false)
    setMappingsDirty(false)
    setMappingsVisited(false)
    setAccessVisited(props.initialSection === 'access')
    setPendingPricingName(null)
    setCloseConfirm(false)
  }, [
    props.open,
    props.initialSection,
    props.currentRow?.id,
    props.currentRow?.model_name,
  ])

  useEffect(() => {
    if (!props.open) {
      form.reset(MODEL_FORM_DEFAULT_VALUES)
      loadedKey.current = ''
      loadedRevision.current = undefined
      return
    }
    const key = currentRow?.id
      ? `metadata:${currentRow.id}`
      : `channel:${currentRow?.model_name ?? ''}`
    if (loadedKey.current === key || (isEditing && !modelQuery.data)) return
    form.reset(
      isEditing && modelQuery.data
        ? transformModelToFormDefaults(modelQuery.data)
        : {
            ...MODEL_FORM_DEFAULT_VALUES,
            model_name: currentRow?.model_name ?? '',
            display_name: currentRow?.display_name ?? '',
          }
    )
    loadedKey.current = key
    loadedRevision.current = modelQuery.data?.revision
  }, [props.open, currentRow, isEditing, modelQuery.data, form])

  const save = useMutation({
    meta: { errorToast: false },
    onMutate: () => form.clearErrors('root.server'),
    mutationFn: async (values: ModelFormValues) => {
      const completed: string[] = []
      let active = 'metadata'
      try {
        if (
          currentRow &&
          scopedDirty &&
          (values.model_name !== currentRow.model_name ||
            values.name_rule !== currentRow.name_rule)
        )
          throw new Error(
            '调用 ID 或匹配规则变更后，原模型的定价、渠道和使用设置仍属于原模型。请分别编辑。'
          )
        if (parameterState?.dirty && !parameterState.valid)
          throw new Error('请核对模型能力参数。')
        const metadata =
          metadataDirty ||
          parameterState?.dirty ||
          !currentRow?.model_name ||
          (!isEditing && !scopedDirty)
        active = 'access'
        const access = accessDirty
          ? await accessEditor.current?.read()
          : undefined
        if (accessDirty && !access)
          throw new Error('请等使用设置加载完成后重试。')
        active = 'connections'
        const mappings = mappingsEditor.current?.read() ?? []
        if (mappingsDirty && !mappings.length)
          throw new Error('请重新核对渠道映射。')
        active = 'pricing'
        const price =
          pricingDirty || referencePricing
            ? await priceEditor.current?.read()
            : undefined
        if ((pricingDirty || referencePricing) && !price)
          throw new Error('请等定价加载完成后重试。')

        if (price) {
          await saveModelPricing([price])
          completed.push('定价')
          setReferencePricing(undefined)
          setPricingDirty(false)
          setPricingRevision((revision) => revision + 1)
          await invalidateModelPricing(queryClient)
        }
        active = 'connections'
        for (const mapping of mappings) {
          await mapping.save()
          completed.push('渠道“' + mapping.name + '”')
        }
        if (metadata) {
          active = 'metadata'
          const payload = {
            ...transformFormDataToModelPayload(values),
            ...(parameterState?.dirty
              ? { actvero_parameters: parameterState.draft }
              : {}),
            ...(access ? { actvero_publication: access } : {}),
          }
          const response = currentRow?.id
            ? await updateModel(
                { ...payload, id: currentRow.id },
                loadedRevision.current
              )
            : await createModel(payload)
          if (!response.success)
            throw createServerError(response, t('Operation failed'))
        } else if (access) {
          active = 'access'
          await accessEditor.current!.save(access)
        }
      } catch (error) {
        setSection(active)
        const reason = getServerErrorMessage(error, t('Operation failed'))
        throw new Error(
          (completed.length
            ? '已保存' + completed.join('、') + '。其余修改仍在草稿中。'
            : '') + reason
        )
      }
    },
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: modelsQueryKeys.all }),
        queryClient.invalidateQueries({ queryKey: ['pricing'] }),
        queryClient.invalidateQueries({ queryKey: vendorsQueryKeys.all }),
      ])
      toast.success('模型已保存')
      props.onOpenChange(false)
    },
    onError: (error) =>
      form.setError('root.server', { message: error.message }),
  })
  const isSubmitting = save.isPending
  const handleFillEndpointTemplate = (key: string) => {
    const template = ENDPOINT_TEMPLATES[key]
    if (template) {
      form.setValue('endpoints', JSON.stringify({ [key]: template }, null, 2), {
        shouldDirty: true,
      })
    }
  }
  const close = (open: boolean) => {
    if (!open && isSubmitting) return
    if (
      !open &&
      (metadataDirty ||
        parameterState?.dirty ||
        pricingDirty ||
        referencePricing ||
        accessDirty ||
        mappingsDirty)
    ) {
      setCloseConfirm(true)
      return
    }
    props.onOpenChange(open)
  }

  return (
    <>
      <Sheet open={props.open} onOpenChange={close}>
        <SheetContent
          showCloseButton={false}
          className={sideDrawerContentClassName('sm:max-w-none')}
        >
          <SheetHeader className={sideDrawerHeaderClassName()}>
            <div className='flex min-w-0 items-center justify-between gap-2'>
              <SheetTitle className='min-w-0'>
                <Button
                  type='button'
                  variant='ghost'
                  className='max-w-full justify-start'
                  onClick={() => close(false)}
                  disabled={isSubmitting}
                >
                  <ChevronLeft data-icon='inline-start' />
                  <span className='truncate'>
                    {currentRow?.model_name ||
                      form.watch('model_name') ||
                      t('Create Model')}
                  </span>
                  <span className='sr-only'>返回模型列表</span>
                </Button>
              </SheetTitle>
              {props.renderParameters &&
                form.watch('name_rule') === 0 &&
                form.watch('model_name') &&
                (!parameterState || parameterState.draft.kind === 'chat') && (
                  <Button
                    ref={referenceButton}
                    type='button'
                    variant='outline'
                    size='sm'
                    className='shrink-0'
                    onClick={() => setReferenceOpen(true)}
                    disabled={!parameterState || isSubmitting}
                  >
                    <Download data-icon='inline-start' />
                    从远程拉取
                  </Button>
                )}
            </div>
            <SheetDescription className='sr-only'>模型配置</SheetDescription>
          </SheetHeader>
          <Tabs
            value={section}
            onValueChange={(value) => {
              setSection(value)
              if (value === 'pricing') setPricingVisited(true)
              if (value === 'access') setAccessVisited(true)
              if (value === 'connections') setMappingsVisited(true)
            }}
            className='shrink-0 px-4'
          >
            <TabsList
              className={
                props.renderAccess
                  ? 'grid w-full grid-cols-2 gap-1 group-data-horizontal/tabs:h-auto sm:grid-cols-4'
                  : 'grid w-full grid-cols-3 group-data-horizontal/tabs:h-auto'
              }
            >
              <TabsTrigger
                value='metadata'
                className='h-auto min-w-0 whitespace-normal'
              >
                {t('Model metadata')}
              </TabsTrigger>
              <TabsTrigger
                value='pricing'
                disabled={!hasModelName}
                className='h-auto min-w-0 whitespace-normal'
              >
                {t('Pricing')}
              </TabsTrigger>
              <TabsTrigger
                value='connections'
                disabled={!hasModelName}
                className='h-auto min-w-0 whitespace-normal'
              >
                {t('Channels and groups')}
              </TabsTrigger>
              {props.renderAccess && (
                <TabsTrigger
                  value='access'
                  disabled={!hasModelName || targetRule !== 0}
                  className='h-auto min-w-0 whitespace-normal'
                >
                  使用设置
                </TabsTrigger>
              )}
            </TabsList>
          </Tabs>
          {props.open &&
            accessVisited &&
            targetName &&
            targetRule === 0 &&
            props.renderAccess && (
              <div
                inert={isSubmitting}
                className={
                  section === 'access'
                    ? 'flex min-h-0 flex-1 flex-col overflow-y-auto px-4'
                    : 'hidden'
                }
              >
                {props.renderAccess(targetName, {
                  section: 'access',
                  onParameters: () => {
                    setSection('metadata')
                    setAccessVisited(true)
                  },
                  onPricing: () => {
                    setSection('pricing')
                    setPricingVisited(true)
                  },
                  onDirtyChange: setAccessDirty,
                  draftRef: accessEditor,
                })}
              </div>
            )}
          {props.open && (
            <div
              inert={isSubmitting}
              className={
                section === 'metadata'
                  ? 'flex min-h-0 flex-1 flex-col'
                  : 'hidden'
              }
            >
              {modelQuery.isError ? (
                <ErrorState
                  description={modelQuery.error.message}
                  onRetry={() => void modelQuery.refetch()}
                />
              ) : null}
              {isEditing && modelQuery.isPending && <LoadingState />}
              {!modelQuery.isError && !(isEditing && modelQuery.isPending) && (
                <Form {...form}>
                  <form
                    id={formId}
                    onSubmit={form.handleSubmit(
                      (values) => save.mutate(values),
                      () => setSection('metadata')
                    )}
                    className={sideDrawerFormClassName()}
                  >
                    {/* Basic Information */}
                    <SideDrawerSection>
                      <h3 className='text-sm font-semibold'>
                        {t('Basic Information')}
                      </h3>

                      <FormField
                        control={form.control}
                        name='model_name'
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel required>调用 ID</FormLabel>
                            <FormControl>
                              <Input
                                readOnly={!currentRow && scopedDirty}
                                placeholder={t('gpt-4, claude-3-opus, etc.')}
                                {...field}
                              />
                            </FormControl>
                            {isEditing &&
                              form.watch('model_name') !==
                                currentRow?.model_name && (
                                <FormDescription className='text-warning'>
                                  {t(
                                    'Renaming metadata does not rename channel models or move pricing. Existing prices stay with the original model name.'
                                  )}
                                </FormDescription>
                              )}
                            <FormMessage />
                          </FormItem>
                        )}
                      />

                      <FormField
                        control={form.control}
                        name='display_name'
                        render={({ field, fieldState }) => (
                          <Field data-invalid={fieldState.invalid}>
                            <FieldLabel htmlFor='model-display-name'>
                              展示名称
                            </FieldLabel>
                            <Input
                              id='model-display-name'
                              placeholder={
                                form.watch('model_name') ||
                                '例如：DeepSeek V4.1 Flash'
                              }
                              maxLength={100}
                              disabled={form.watch('name_rule') !== 0}
                              aria-invalid={fieldState.invalid}
                              {...field}
                            />
                            {fieldState.error && (
                              <p
                                role='alert'
                                className='text-sm text-destructive'
                              >
                                {fieldState.error.message}
                              </p>
                            )}
                          </Field>
                        )}
                      />

                      <FormField
                        control={form.control}
                        name='icon'
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>{t('Icon')}</FormLabel>
                            <FormControl>
                              <LobeIconField
                                key={`${currentRow?.id ?? 'new'}-${props.open}`}
                                value={field.value ?? ''}
                                onChange={field.onChange}
                                allowInheritance
                                inheritedIcon={selectedVendor?.icon}
                                inheritedName={selectedVendor?.name}
                              />
                            </FormControl>
                            <FormMessage />
                          </FormItem>
                        )}
                      />

                      <FormField
                        control={form.control}
                        name='vendor_id'
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>{t('Vendor')}</FormLabel>
                            <FormControl>
                              <Combobox
                                options={vendors.map((vendor) => ({
                                  value: String(vendor.id),
                                  label: vendor.name,
                                }))}
                                onValueChange={(value) =>
                                  field.onChange(
                                    value ? Number.parseInt(value) : 0
                                  )
                                }
                                value={field.value ? String(field.value) : null}
                                className='w-full'
                                placeholder={t('Select vendor')}
                              />
                            </FormControl>
                            <FormMessage />
                          </FormItem>
                        )}
                      />

                      <FormField
                        control={form.control}
                        name='tags'
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>{t('Tags')}</FormLabel>
                            <FormControl>
                              <TagInput
                                value={field.value || []}
                                onChange={field.onChange}
                                placeholder={t('Add tags...')}
                              />
                            </FormControl>
                            <FormDescription>
                              {t('Press Enter or comma to add tags')}
                            </FormDescription>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                    </SideDrawerSection>

                    {props.renderParameters &&
                      form.watch('name_rule') === 0 &&
                      form.watch('model_name') && (
                        <SideDrawerSection>
                          {props.renderParameters(targetName, {
                            onChange: setParameterState,
                            referenceOpen,
                            closeReference: () => setReferenceOpen(false),
                            restoreReferenceFocus: () =>
                              referenceButton.current?.focus(),
                            pricingDirty: pricingDirty || !!referencePricing,
                            onReferencePricing: hasModelName
                              ? (draft) => {
                                  setReferencePricing(draft)
                                  setPricingVisited(true)
                                }
                              : undefined,
                          })}
                        </SideDrawerSection>
                      )}
                    {/* Matching Configuration */}
                    <SideDrawerSection>
                      <h3 className='text-sm font-semibold'>
                        {t('Matching Rules')}
                      </h3>

                      <FormField
                        control={form.control}
                        name='name_rule'
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>{t('Name Rule')}</FormLabel>
                            <FormControl>
                              <RadioGroup
                                onValueChange={(value) =>
                                  field.onChange(Number.parseInt(value))
                                }
                                disabled={scopedDirty}
                                value={String(field.value)}
                                className='grid grid-cols-2 gap-4'
                              >
                                {getNameRuleOptions(t).map((option) => (
                                  <div
                                    key={option.value}
                                    className='flex items-center space-x-2'
                                  >
                                    <RadioGroupItem
                                      value={String(option.value)}
                                      id={`rule-${option.value}`}
                                    />
                                    <Label
                                      htmlFor={`rule-${option.value}`}
                                      className='cursor-pointer font-normal'
                                    >
                                      {option.label}
                                    </Label>
                                  </div>
                                ))}
                              </RadioGroup>
                            </FormControl>
                            <FormDescription>
                              {t(
                                'Matching rules apply to metadata. Pricing is configured for each concrete model.'
                              )}
                            </FormDescription>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                    </SideDrawerSection>

                    {/* Endpoints Configuration */}
                    <SideDrawerSection>
                      <div className='flex items-center justify-between'>
                        <h3 className='text-sm font-semibold'>
                          {t('Endpoints')}
                        </h3>
                        <Combobox
                          options={Object.keys(ENDPOINT_TEMPLATES).map(
                            (key) => ({ value: key, label: key })
                          )}
                          onValueChange={(value: string | null) => {
                            if (value) handleFillEndpointTemplate(value)
                          }}
                          className='w-[200px]'
                          placeholder={t('Load template...')}
                          aria-label={t('Load template...')}
                        />
                      </div>

                      <FormField
                        control={form.control}
                        name='endpoints'
                        render={({ field }) => (
                          <FormItem>
                            <FormLabel>{t('Endpoint Configuration')}</FormLabel>
                            <FormControl>
                              <JsonEditor
                                value={field.value || ''}
                                onChange={field.onChange}
                                keyPlaceholder='endpoint_type'
                                valuePlaceholder='{"path": "/v1/...", "method": "POST"}'
                                keyLabel='Endpoint Type'
                                valueLabel='Configuration'
                                valueType='any'
                                emptyMessage={t(
                                  'No endpoints configured. Switch to JSON mode or add rows to define endpoints.'
                                )}
                              />
                            </FormControl>
                            <FormDescription>
                              {t(
                                'Define API endpoints for this model (JSON format)'
                              )}
                            </FormDescription>
                            <FormMessage />
                          </FormItem>
                        )}
                      />
                    </SideDrawerSection>

                    {/* Status & Sync */}
                    <SideDrawerSection>
                      <h3 className='text-sm font-semibold'>
                        {t('Status & Sync')}
                      </h3>

                      <FormField
                        control={form.control}
                        name='status'
                        render={({ field }) => (
                          <FormItem className={sideDrawerSwitchItemClassName()}>
                            <div className='flex flex-col gap-0.5'>
                              <FormLabel className='text-base'>
                                {t('Model square visibility')}
                              </FormLabel>
                              <FormDescription>
                                {t(
                                  'Allow listing when a channel is available and the user has group access. This does not change API access.'
                                )}
                              </FormDescription>
                            </div>
                            <FormControl>
                              <Switch
                                checked={field.value}
                                onCheckedChange={field.onChange}
                              />
                            </FormControl>
                          </FormItem>
                        )}
                      />

                      <FormField
                        control={form.control}
                        name='sync_official'
                        render={({ field }) => (
                          <FormItem className={sideDrawerSwitchItemClassName()}>
                            <div className='flex flex-col gap-0.5'>
                              <FormLabel className='text-base'>
                                {t('Allow metadata sync')}
                              </FormLabel>
                              <FormDescription>
                                {t(
                                  'Allows selected fields to be overwritten after a sync preview. No automatic synchronization.'
                                )}
                              </FormDescription>
                            </div>
                            <FormControl>
                              <Switch
                                checked={field.value}
                                onCheckedChange={field.onChange}
                              />
                            </FormControl>
                          </FormItem>
                        )}
                      />
                    </SideDrawerSection>
                  </form>
                </Form>
              )}
            </div>
          )}
          {props.open && pricingVisited && hasModelName && (
            <div
              inert={isSubmitting}
              className={
                section === 'pricing'
                  ? 'flex min-h-0 flex-1 flex-col'
                  : 'hidden'
              }
            >
              {targetRule !== 0 && (
                <div className='space-y-2 p-4'>
                  <p className='text-sm text-muted-foreground'>
                    {t(
                      'Select a concrete model to configure pricing. Metadata matching does not propagate prices.'
                    )}
                  </p>
                  <Combobox
                    value={pricingName}
                    onValueChange={(value) => {
                      if (pricingDirty) {
                        setPendingPricingName(value ?? '')
                        setCloseConfirm(true)
                      } else {
                        setPricingName(value ?? '')
                      }
                    }}
                    options={(savedModel?.matched_models ?? []).map((name) => ({
                      value: name,
                      label: name,
                    }))}
                    aria-label={t('Select model')}
                    className='w-full'
                    placeholder={t('Select model')}
                  />
                </div>
              )}
              {(targetRule === 0 || pricingName) && (
                <ModelPricingPanel
                  draftRef={priceEditor}
                  onDirtyChange={setPricingDirty}
                  referenceDraft={referencePricing}
                  key={`${targetRule === 0 ? targetName : pricingName}:${pricingRevision}`}
                  modelName={targetRule === 0 ? targetName : pricingName}
                />
              )}
            </div>
          )}
          {props.open && mappingsVisited && hasModelName && (
            <div
              inert={isSubmitting}
              className={
                section === 'connections'
                  ? 'min-h-0 flex-1 overflow-y-auto'
                  : 'hidden'
              }
            >
              {props.renderMappings &&
                targetRule === 0 &&
                props.renderMappings(targetName, {
                  draftRef: mappingsEditor,
                  onDirtyChange: setMappingsDirty,
                })}
              {savedModel && (
                <ModelConnections
                  model={savedModel}
                  showChannels={!props.renderMappings || targetRule !== 0}
                />
              )}
            </div>
          )}
          <SheetFooter className={sideDrawerFooterClassName('flex-wrap')}>
            {form.formState.errors.root?.server?.message && (
              <Alert variant='destructive' className='col-span-2 basis-full'>
                <AlertDescription className='break-words'>
                  {form.formState.errors.root.server.message}
                </AlertDescription>
              </Alert>
            )}
            <Button
              form={formId}
              type='submit'
              disabled={
                isSubmitting ||
                modelQuery.isError ||
                (isEditing && modelQuery.isPending)
              }
            >
              {isSubmitting ? t('Saving...') : '保存模型'}
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>
      <ConfirmDialog
        open={closeConfirm}
        onOpenChange={(open) => {
          setCloseConfirm(open)
          if (!open) setPendingPricingName(null)
        }}
        title={t('Discard unsaved changes?')}
        desc={t('Your changes have not been saved.')}
        confirmText={t('Discard changes')}
        handleConfirm={() => {
          setCloseConfirm(false)
          if (pendingPricingName !== null) {
            setPricingName(pendingPricingName)
            setPendingPricingName(null)
            setPricingDirty(false)
          } else {
            props.onOpenChange(false)
          }
        }}
      />
    </>
  )
}
