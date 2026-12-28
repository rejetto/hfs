// This file is part of HFS - Copyright 2021-2023, Massimo Melina <a@rejetto.com> - License https://www.gnu.org/licenses/gpl-3.0.txt

import { createElement as h, Fragment, ReactNode, useEffect, useRef, useState } from 'react'
import { FieldProps } from '.'
import { Autocomplete, IconButton, InputAdornment, TextField } from '@mui/material'
import { Visibility, VisibilityOff } from '@mui/icons-material'
import { StandardTextFieldProps } from '@mui/material/TextField/TextField'

export interface StringFieldProps extends FieldProps<string>, Partial<Omit<StandardTextFieldProps, 'label' | 'onChange' | 'value'>> {
    typing?: boolean // change state as the user is typing
    onTyping?: (v: string) => string | false
    min?: number
    max?: number
    required?: boolean
    start?: ReactNode
    end?: ReactNode
    wrap?: boolean
}
export function StringField({
    value, onChange, min, max, required, setApi, typing, start, end, onTyping, suggestions, wrap, fieldRef,
    InputProps, InputLabelProps, inputProps, slotProps, ...props
}: StringFieldProps) {
    const normalized = value ?? ''
    setApi?.({
        getError() {
            return !value && required ? "required"
                : value?.length! < min! ? "too short"
                    : value?.length! > max! ? "too long"
                        : false
        }
    })
    const [state, setState] = useState(normalized)
    const [revealed, setRevealed] = useState(false)

    const lastChange = useRef(normalized)
    useEffect(() => {
        setState(normalized)
        lastChange.current = normalized
    }, [normalized])
    const valueFocusing = useRef<string | undefined>()
    const autoFillDetected = useRef(false)
    const render = (params: any) => {
        // callers still use both legacy adornments and StringField's shortcuts, so keep them equivalent under slotProps
        const inputSlotProps = {
            ...slotProps?.input,
            ...InputProps,
            ...params?.slotProps?.input,
        }
        const htmlInput = {
            ...slotProps?.htmlInput,
            ...inputProps,
            ...params?.slotProps?.htmlInput,
        }
        // plugins may set the password type directly on the native input
        const password = (htmlInput.type ?? inputSlotProps.type ?? props.type) === 'password'
        if (password && revealed)
            htmlInput.type = 'text'
        const toggle = password && h(IconButton, {
            size: 'small', edge: 'end', disabled: props.disabled,
            'aria-label': revealed ? "Hide password" : "Show password",
            onMouseDown: event => event.preventDefault(), // keep focus on the input to avoid committing edits
            onClick: () => setRevealed(value => !value),
        }, h(revealed ? VisibilityOff : Visibility, { fontSize: 'small' }))
        return h(TextField, {
            fullWidth: true,
            ...params,
            ...props,
            ref: fieldRef,
            sx: props.label ? props.sx : Object.assign({ '& .MuiInputBase-input': { pt: 1.5 } }, props.sx),
            value: state,
            // v9 routes TextField customization through slotProps; keep the old callers working by folding the legacy props in here
            slotProps: {
                ...slotProps,
                input: {
                    ...inputSlotProps,
                    startAdornment: addShortcutAdornment('start', start, inputSlotProps.startAdornment),
                    endAdornment: addShortcutAdornment('end', toggle ? h(Fragment, {}, end, toggle) : end, inputSlotProps.endAdornment),
                },
                inputLabel: state || props.placeholder || InputLabelProps || slotProps?.inputLabel ? {
                    shrink: true,
                    ...params?.slotProps?.inputLabel,
                    ...InputLabelProps,
                    ...slotProps?.inputLabel,
                } : undefined,
                htmlInput,
            },
            onChange(ev) {
                let val = ev.target.value
                if (wrap && val.includes('\n')) return // prevent newlines, we are a wrapped yet single line
                if (onTyping) {
                    const res = onTyping(val)
                    if (res === false) return
                    val = res
                }
                setState(val)
                if (typing || autoFillDetected.current || valueFocusing.current === undefined)
                    go(ev, val)
            },
            onKeyDown(ev) {
                props.onKeyDown?.(ev)
                autoFillDetected.current = ev.code === undefined
                if (ev.key === 'Enter' && (ev.target as HTMLElement).ariaExpanded !== 'true') // don't act if suggestion list is expanded
                    go(ev)
            },
            onFocus(ev) {
                valueFocusing.current = ev.target.value
            },
            onBlur(ev) {
                props.onBlur?.(ev)
                if (valueFocusing.current !== ev.target.value)
                    go(ev)
            },
        })
    }
    return !suggestions ? render(null)
        : h(Autocomplete, {
            freeSolo: true,
            options: suggestions,
            renderInput: render,
            onChange(ev, v) {
                go(ev, v as string)
            }
        })

    function addShortcutAdornment(position: 'start' | 'end', shortcut: ReactNode, existing: ReactNode) {
        if (!shortcut)
            return existing
        const shortcutAdornment = h(InputAdornment, { position }, shortcut)
        return position === 'start'
            ? h(Fragment, {}, shortcutAdornment, existing)
            : h(Fragment, {}, existing, shortcutAdornment)
    }

    function go(event: any, newVal: string=state) {
        newVal = newVal?.trim()
        if (newVal === lastChange.current) return // don't compare to 'value' as that represents only accepted changes, while we are interested also in changes through discarded values
        lastChange.current = newVal
        onChange(newVal, {
            was: value,
            event,
            cancel() {
                setState(normalized)
            }
        })
    }
}
