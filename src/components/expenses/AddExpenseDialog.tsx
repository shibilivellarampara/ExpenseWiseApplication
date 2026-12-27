'use client';

import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogFooter,
  DialogTrigger,
  DialogTitle,
  DialogClose,
} from '@/components/ui/dialog';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { useForm, UseFormReturn } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import * as z from 'zod';
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from '@/components/ui/form';
import { Input, InputProps } from '@/components/ui/input';
import { Loader2, Pilcrow, Trash2, PlusCircle, X, Check } from 'lucide-react';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import * as React from 'react';
import { useState, useMemo, useEffect, useCallback, useTransition } from 'react';
import { useToast } from '@/hooks/use-toast';
import { useDoc, useFirestore, useUser, useCollection, useMemoFirebase, setDocumentNonBlocking, commitBatchNonBlocking } from '@/firebase';
import { collection, doc, serverTimestamp, writeBatch, WriteBatch, increment, query, orderBy, limit, Timestamp } from 'firebase/firestore';
import { UserProfile, Category, Tag, Account, Debt, Expense, EnrichedExpense } from '@/lib/types';
import { getLinkedSpaceIds, addExpenseMirrorToBatch } from '@/lib/shared-space';
import { rememberPendingExpense, newDebtDocument, NewDebt, PendingExpenseValues } from '@/lib/pending-expenses';
import * as LucideIcons from 'lucide-react';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Label } from '@/components/ui/label';
import { cn, generateColorStyle } from '@/lib/utils';
import { suggestExpenseDetails } from '@/ai/flows/suggest-expense-details';
import { availableIcons } from '@/lib/defaults';
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList, CommandPrimitive } from '@/components/ui/command';
import { Badge } from '@/components/ui/badge';
import { useDebounce } from 'use-debounce';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { DateTimePicker } from '@/components/DateTimePicker';
import { Button } from '@/components/ui/button';

// The tags and categories used most in this many of the latest entries are offered as one-tap buttons.
const RECENT_EXPENSES = 50;
const MAX_COMMON_ITEMS = 6;
const NO_EXPENSES: Expense[] = [];
// The category list entry that opens the "Add New Category" dialog instead of being selected.
const CREATE_CATEGORY = '__create__';
const NEW_PERSON = '__new_person__';

// --- Helper Logic ---

const mostUsed = <T extends { id: string }>(items: T[], usedIds: (string | undefined)[]): T[] => {
    const uses = new Map<string, number>();
    usedIds.forEach(id => id && uses.set(id, (uses.get(id) ?? 0) + 1));
    return items
        .filter(item => uses.has(item.id))
        .sort((a, b) => uses.get(b.id)! - uses.get(a.id)!)
        .slice(0, MAX_COMMON_ITEMS);
};

// Money to or from another person. "Self Transfer", between own accounts, is a different category.
const isTransferCategory = (category?: Category) => category?.name.trim().toLowerCase() === 'transfer';

const createExpenseSchema = (settings: UserProfile['expenseFieldSettings'] | undefined, transferCategoryIds: string[]) => {
  const shape: any = {
    type: z.enum(['expense', 'income']).default('expense'),
    date: z.date({ required_error: 'A date is required.' }),
    amount: z.coerce.number({ invalid_type_error: 'Please enter a valid amount.' }).positive({ message: 'Amount must be positive.' }),
    accountId: z.string().min(1, 'Please select an account.'),
    categoryId: z.string().optional().or(z.literal('')),
    description: z.string().optional().or(z.literal('')),
    tagIds: z.array(z.string()).optional(),
    addToDebts: z.boolean().optional(),
    debtPerson: z.string().optional(),
  };

  if (settings?.isCategoryRequired) {
    shape.categoryId = z.string().min(1, 'Category is required.');
  }
  if (settings?.isDescriptionRequired) {
    shape.description = z.string().min(1, 'Description is required.');
  }
  if (settings?.isTagRequired) {
    shape.tagIds = z.array(z.string()).min(1, 'At least one tag is required.');
  }

  return z.object(shape).superRefine((values: any, context) => {
    if (values.addToDebts && transferCategoryIds.includes(values.categoryId) && !values.debtPerson?.trim()) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ['debtPerson'], message: 'Choose who this was with.' });
    }
  });
};

// --- Internal Components ---

type QuickAddType = 'Category' | 'Tag';

const defaultQuickAddIcon = (type: QuickAddType) => type === 'Category' ? 'Shapes' : 'Tag';

interface QuickAddItemDialogProps {
    type: QuickAddType;
    initialName: string;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onSave: (name: string, icon: string) => Promise<string | undefined>;
}

/**
 * Belongs next to the form, not inside the tag or category list: those lists close as soon as the
 * focus leaves them, and everything rendered inside them closes with them.
 */
function QuickAddItemDialog({ type, initialName, open, onOpenChange, onSave }: QuickAddItemDialogProps) {
    const nameRef = React.useRef<HTMLInputElement>(null);
    const [name, setName] = useState(initialName);
    const [icon, setIcon] = useState(defaultQuickAddIcon(type));
    const [isSaving, setIsSaving] = useState(false);
    const [iconPopoverOpen, setIconPopoverOpen] = useState(false);

    useEffect(() => {
        if (!open) return;
        setName(initialName);
        setIcon(defaultQuickAddIcon(type));
    }, [open, type, initialName]);

    const renderIcon = (iconName: string) => {
        const IconComponent = (LucideIcons as any)[iconName];
        return IconComponent ? <IconComponent className="h-5 w-5" /> : <Pilcrow className="h-5 w-5" />;
    };

    const handleSave = async () => {
        if (!name.trim() || isSaving) return;
        setIsSaving(true);
        const newId = await onSave(name.trim(), icon);
        if (newId) onOpenChange(false);
        setIsSaving(false);
    };

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent onOpenAutoFocus={(e) => { e.preventDefault(); nameRef.current?.focus(); }}>
                <DialogHeader>
                    <DialogTitle>Add New {type}</DialogTitle>
                </DialogHeader>
                <div className="space-y-4 py-4" onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()}>
                    <Input
                        ref={nameRef}
                        placeholder={`${type} Name`}
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                        onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); handleSave(); } }}
                    />
                    <Popover modal open={iconPopoverOpen} onOpenChange={setIconPopoverOpen}>
                        <PopoverTrigger asChild>
                            <Button variant="outline" className="w-full justify-start">
                                {renderIcon(icon)}
                                <span className="ml-2">{icon}</span>
                            </Button>
                        </PopoverTrigger>
                        <PopoverContent className="w-auto grid grid-cols-5 gap-2 max-h-[min(18rem,var(--radix-popover-content-available-height))] overflow-y-auto">
                            {availableIcons.map(iconName => (
                                <Button key={iconName} variant="ghost" size="icon" onClick={() => {setIcon(iconName); setIconPopoverOpen(false);}}>
                                    {renderIcon(iconName)}
                                </Button>
                            ))}
                        </PopoverContent>
                    </Popover>
                </div>
                <DialogFooter>
                    <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
                    <Button onClick={handleSave} disabled={isSaving || !name.trim()}>
                        {isSaving && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                        Save
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}

const FloatingLabelInput = React.forwardRef<HTMLInputElement, InputProps & { label: string }>(
    ({ className, label, id, ...props }, ref) => {
        const hasValue = props.value !== undefined && props.value !== null && String(props.value) !== '';
        return (
            <div className="relative">
                <Input
                    ref={ref}
                    id={id}
                    placeholder=" "
                    className={cn("peer h-14 pt-5 text-base floating-input", className)}
                    data-has-value={hasValue}
                    {...props}
                />
                <Label
                    htmlFor={id}
                    className={cn(
                        "absolute left-3 text-muted-foreground transition-all bg-background px-1 pointer-events-none",
                         "top-1/2 -translate-y-1/2 text-base peer-focus:top-0 peer-focus:-translate-y-1/2 peer-focus:text-xs peer-focus:font-medium",
                         "peer-data-[has-value=true]:top-0 peer-data-[has-value=true]:-translate-y-1/2 peer-data-[has-value=true]:text-xs peer-data-[has-value=true]:font-medium"
                    )}
                >
                    {label}
                </Label>
            </div>
        );
    }
);
FloatingLabelInput.displayName = 'FloatingLabelInput';

const FloatingLabelSelect = React.forwardRef<HTMLButtonElement, React.ComponentProps<typeof SelectTrigger> & { label: string; children: React.ReactNode; onValueChange: (value: string) => void; value?: string }>(
    ({ className, label, id, children, onValueChange, value, ...props }, ref) => {
        const hasValue = !!value;
        return (
            <div className="relative">
                 <Select onValueChange={onValueChange} value={value}>
                    <SelectTrigger ref={ref} id={id} className={cn("peer h-14 pt-4 text-base floating-input", className)} data-has-value={hasValue} {...props}>
                        <SelectValue placeholder=" "/>
                    </SelectTrigger>
                    <SelectContent>
                        {children}
                    </SelectContent>
                </Select>
                 <Label
                    htmlFor={id}
                     className={cn(
                        "absolute left-3 text-muted-foreground transition-all bg-background px-1 pointer-events-none",
                        "top-1/2 -translate-y-1/2 text-base peer-focus:top-0 peer-focus:-translate-y-1/2 peer-focus:text-xs peer-focus:font-medium",
                        hasValue && "top-0 -translate-y-1/2 text-xs font-medium"
                    )}
                >
                    {label}
                </Label>
            </div>
        )
    }
);
FloatingLabelSelect.displayName = 'FloatingLabelSelect';

/** One-tap buttons for the tags or categories used most. */
const QuickPickButtons = ({ items, onPick }: { items: { id: string; name: string; icon?: string }[]; onPick: (id: string) => void }) => {
    if (items.length === 0) return null;
    return (
        // Keys pressed here are for these buttons, not for a list around them.
        <div className="mt-2 flex flex-wrap gap-1.5" onKeyDown={(e) => e.stopPropagation()}>
            {items.map(item => {
                const Icon = (LucideIcons as any)[item.icon || ''] || Pilcrow;
                return (
                    <button
                        key={item.id}
                        type="button"
                        // Leaves the focus where it is, so the keyboard neither opens nor closes.
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={(e) => { e.stopPropagation(); onPick(item.id); }}
                        className="flex h-8 max-w-full items-center gap-1.5 rounded-full border bg-background px-3 text-xs font-medium hover:bg-accent"
                    >
                        <Icon className="h-3.5 w-3.5 flex-shrink-0" />
                        <span className="truncate">{item.name}</span>
                    </button>
                );
            })}
        </div>
    );
};

/** For a transfer: asks whether it is also a debt, and with whom. */
const DebtFields = ({ form, isIncome }: { form: UseFormReturn<any>; isIncome: boolean }) => {
    const addToDebts = !!form.watch('addToDebts');
    return (
        <div className="space-y-3 rounded-md border p-3">
            <div className="flex items-center justify-between gap-3">
                <Label htmlFor="addToDebts" className="cursor-pointer space-y-1">
                    <span className="block text-sm font-medium">Add this to Debts?</span>
                    <span className="block text-xs font-normal text-muted-foreground">
                        {isIncome ? 'You got this money from someone' : 'You gave this money to someone'}
                    </span>
                </Label>
                <Switch
                    id="addToDebts"
                    checked={addToDebts}
                    onCheckedChange={(checked) => {
                        form.setValue('addToDebts', checked, { shouldDirty: true });
                        if (!checked) form.setValue('debtPerson', '');
                        form.clearErrors('debtPerson');
                    }}
                />
            </div>
            {addToDebts && <DebtPersonField form={form} isIncome={isIncome} />}
        </div>
    );
};

const DebtPersonField = ({ form, isIncome }: { form: UseFormReturn<any>; isIncome: boolean }) => {
    const { user } = useUser();
    const firestore = useFirestore();
    const debtsQuery = useMemoFirebase(() => user ? query(collection(firestore, `users/${user.uid}/debts`), orderBy('date', 'desc')) : null, [user, firestore]);
    const { data: debts, isLoading } = useCollection<Debt>(debtsQuery);
    // People from the Debts screen, the latest first.
    const people = useMemo(() => [...new Set((debts || []).map(debt => debt.personName))], [debts]);
    const [isNewPerson, setIsNewPerson] = useState(false);
    const label = isIncome ? 'From whom? *' : 'To whom? *';

    if (isLoading) return <Skeleton className="h-14 w-full bg-foreground/10" />;

    return (
        <FormField control={form.control} name="debtPerson" render={({ field }) => (
            <FormItem>
                {isNewPerson || people.length === 0 ? (
                    <>
                        <FloatingLabelInput label={label} id="debtPerson" {...field} value={field.value ?? ''} autoFocus={isNewPerson} />
                        {people.length > 0 && (
                            <button type="button" className="text-xs font-medium text-primary" onClick={() => { setIsNewPerson(false); field.onChange(''); }}>
                                Choose from the list
                            </button>
                        )}
                    </>
                ) : (
                    <FloatingLabelSelect
                        label={label}
                        id="debtPerson"
                        value={field.value || ''}
                        onValueChange={(value) => {
                            if (value === NEW_PERSON) {
                                setIsNewPerson(true);
                                field.onChange('');
                            } else {
                                field.onChange(value);
                            }
                        }}
                    >
                        <SelectItem value={NEW_PERSON} className="text-primary"><div className="flex items-center"><PlusCircle className="mr-2 h-4 w-4" />New person</div></SelectItem>
                        {people.map(person => <SelectItem key={person} value={person}>{person}</SelectItem>)}
                    </FloatingLabelSelect>
                )}
                <FormMessage />
            </FormItem>
        )} />
    );
};

const TagCombobox = ({ field, tags, commonTags, onCreate, isRequired, isSuggesting }: { field: any, tags: Tag[], commonTags: Tag[], onCreate: (name: string) => void, isRequired: boolean, isSuggesting: boolean }) => {
    const inputRef = React.useRef<HTMLInputElement>(null);
    const suggestionsRef = React.useRef<HTMLDivElement>(null);
    const [open, setOpen] = useState(false);
    const [inputValue, setInputValue] = useState("");

    // The list opens below the visible part of the scrolling form. cmdk only scrolls to it when
    // text is deleted, so bring it into view on focus and on every character as well.
    useEffect(() => {
        if (open) suggestionsRef.current?.scrollIntoView({ block: 'nearest' });
    }, [open, inputValue]);

    const selectedTagIds = new Set<string>(field.value as string[] || []);

    const handleUnselect = useCallback((tagId: string) => {
        const currentIds = field.value || [];
        field.onChange(currentIds.filter((id: string) => id !== tagId));
    }, [field]);

    const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
        const input = inputRef.current;
        if (input) {
            if (e.key === "Delete" || e.key === "Backspace") {
                if (input.value === "" && selectedTagIds.size > 0) {
                    const tagIdsArray = Array.from(selectedTagIds);
                    const lastTagId = tagIdsArray.pop();
                    if (typeof lastTagId === 'string') {
                      handleUnselect(lastTagId);
                    }
                }
            }
            if (e.key === "Escape") input.blur();
        }
    };
    
    const filteredTags = useMemo(() => {
        const query = inputValue.toLowerCase().trim();
        if (!query) return tags;
        return tags.filter(tag =>
            tag.name.toLowerCase().includes(query)
        );
    }, [tags, inputValue]);

    const unselectedCommonTags = commonTags.filter(tag => !selectedTagIds.has(tag.id));

    const renderIcon = (iconName: string | undefined, className?: string) => {
        if (!iconName) return null;
        const IconComponent = (LucideIcons as any)[iconName];
        return IconComponent ? <IconComponent className={cn("h-4 w-4", className)} /> : <Pilcrow className={cn("h-4 w-4", className)} />;
    };

    return (
        <Command shouldFilter={false} onKeyDown={handleKeyDown} className={cn('overflow-visible bg-transparent', isSuggesting && 'animate-pulse border-primary/50')}>
             <div className="group rounded-md border border-input text-sm ring-offset-background focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-2 bg-background">
                 <div className="flex gap-1.5 flex-wrap p-2 items-center min-h-14" onClick={(e) => e.stopPropagation()}>
                    {tags.filter(tag => selectedTagIds.has(tag.id)).map(tag => (
                        <Badge
                            key={tag.id}
                            style={generateColorStyle(tag.name)}
                            className="badge-colorful"
                        >
                            {tag.name}
                            <button
                                type="button"
                                className="ml-1 rounded-full outline-none ring-offset-background focus:ring-2 focus:ring-ring focus:ring-offset-2"
                                onClick={(e) => { e.stopPropagation(); handleUnselect(tag.id); }}
                            >
                                <X className="h-3 w-3" />
                            </button>
                        </Badge>
                    ))}
                    <CommandPrimitive.Input
                        ref={inputRef}
                        value={inputValue}
                        onValueChange={(val) => {
                            setInputValue(val);
                            if (val.length >= 0) setOpen(true);
                        }}
                        onBlur={() => setTimeout(() => setOpen(false), 200)}
                        onFocus={() => setOpen(true)}
                        placeholder={selectedTagIds.size > 0 ? "" : `Tags ${isRequired ? '*' : ''}`}
                        className="flex-1 bg-transparent outline-none placeholder:text-muted-foreground text-base md:text-sm h-full p-0 border-none shadow-none focus-visible:ring-0"
                    />
                </div>
            </div>
            {!inputValue && <QuickPickButtons items={unselectedCommonTags} onPick={(id) => field.onChange([...(field.value || []), id])} />}
            <div className="relative mt-2" onClick={(e) => e.stopPropagation()}>
                {open && (
                    <div ref={suggestionsRef} className="absolute w-full z-10 top-0 rounded-md border bg-popover text-popover-foreground shadow-md outline-none animate-in">
                        <CommandList>
                            <ScrollArea className="h-48">
                                <CommandGroup className={cn(
                                    "p-2",
                                    tags.length > 10 ? 'grid grid-cols-2 gap-1' : 'flex flex-col gap-1'
                                )}>
                                    <button
                                        type="button"
                                        onClick={() => { onCreate(inputValue.trim()); setInputValue(""); setOpen(false); }}
                                        className="flex items-center gap-2 p-2 text-sm text-primary cursor-pointer w-full hover:bg-accent rounded-sm"
                                    >
                                        <PlusCircle className="h-4 w-4 flex-shrink-0" />
                                        <span className="truncate">{inputValue.trim() ? `Create "${inputValue.trim()}"` : 'Create new tag'}</span>
                                    </button>
                                    {filteredTags.map(tag => (
                                        <CommandItem
                                            key={tag.id}
                                            value={tag.id}
                                            onSelect={() => { 
                                                setInputValue(""); 
                                                const currentIds = field.value || [];
                                                const newIds = selectedTagIds.has(tag.id)
                                                    ? currentIds.filter((id: string) => id !== tag.id)
                                                    : [...currentIds, tag.id];
                                                field.onChange(newIds); 
                                            }}
                                            className={cn("flex items-center justify-between cursor-pointer rounded-md border px-2 py-1", selectedTagIds.has(tag.id) && "bg-muted")}
                                        >
                                            <div className="flex items-center gap-2 truncate">
                                                {renderIcon(tag.icon)}
                                                <span className="truncate">{tag.name}</span>
                                            </div>
                                            <Check className={cn("h-4 w-4", selectedTagIds.has(tag.id) ? "opacity-100" : "opacity-0")} />
                                        </CommandItem>
                                    ))}
                                </CommandGroup>
                            </ScrollArea>
                        </CommandList>
                    </div>
                )}
            </div>
        </Command>
    );
};

function ExpenseForm({ form, onSubmit, id, accounts, categories, tags, recentExpenses, isEditMode }: { form: UseFormReturn<any>; onSubmit: (e: React.BaseSyntheticEvent) => Promise<void>; id: string; accounts: Account[]; categories: Category[]; tags: Tag[]; recentExpenses: Expense[]; isEditMode: boolean; }) {
    const { user } = useUser();
    const firestore = useFirestore();
    const { toast } = useToast();
    
    const transactionType = form.watch('type');
    const descriptionValue = form.watch('description');
    const categoryIdValue = form.watch('categoryId');
    const tagIdsValue = form.watch('tagIds');

    const [debouncedDescription] = useDebounce(descriptionValue, 500);
    const [debouncedCategoryId] = useDebounce(categoryIdValue, 500);
    const [debouncedTagIds] = useDebounce(tagIdsValue, 500);
    
    const [isSuggesting, startSuggestionTransition] = useTransition();

    const userProfileRef = useMemoFirebase(() => user ? doc(firestore, 'users', user.uid) : null, [user, firestore]);
    const { data: userProfile } = useDoc<UserProfile>(userProfileRef);
     
    const activeAccounts = useMemo(() => accounts?.filter(acc => acc.status === 'active' || acc.status === undefined) || [], [accounts]);
    const activeCategories = useMemo(() => categories?.filter(c => c.status === 'active' || c.status === undefined) || [], [categories]);
    const activeTags = useMemo(() => tags?.filter(t => t.status === 'active' || t.status === undefined) || [], [tags]);
    const commonTags = useMemo(() => mostUsed(activeTags, recentExpenses.flatMap(expense => expense.tagIds ?? [])), [activeTags, recentExpenses]);
    const commonCategories = useMemo(
        () => mostUsed(activeCategories, recentExpenses.filter(expense => expense.type === transactionType).map(expense => expense.categoryId)),
        [activeCategories, recentExpenses, transactionType]
    );
    
    const isAiSuggestionEnabled = userProfile?.dashboardSettings?.isAiSuggestionEnabled ?? true;

    const renderIcon = (iconName: string | undefined, className?: string) => {
        const IconComponent = (LucideIcons as any)[iconName || 'Pilcrow'];
        return IconComponent ? <IconComponent className={cn("mr-2 h-4 w-4", className)} /> : <Pilcrow className={cn("mr-2 h-4 w-4", className)} />;
    };

    useEffect(() => {
        if (isEditMode) return;
        
        const hasInput = debouncedDescription || debouncedCategoryId || (debouncedTagIds && debouncedTagIds.length > 0);
        if (!hasInput || !isAiSuggestionEnabled || activeCategories.length === 0 || activeAccounts.length === 0) return;

        startSuggestionTransition(async () => {
            try {
                const selectedCategory = activeCategories.find(c => c.id === debouncedCategoryId);
                const selectedTags = activeTags.filter(t => debouncedTagIds?.includes(t.id));

                const suggestions = await suggestExpenseDetails({
                    description: debouncedDescription || '',
                    categories: activeCategories.map(({ id, name }) => ({ id, name })),
                    tags: activeTags.map(({ id, name }) => ({ id, name })),
                    accounts: activeAccounts.map(({ id, name }) => ({ id, name })),
                    selectedCategoryId: debouncedCategoryId,
                    selectedCategoryName: selectedCategory?.name,
                    selectedTagIds: debouncedTagIds,
                    selectedTagNames: selectedTags.map(t => t.name),
                });
                
                if (suggestions.categoryId && activeCategories.some(c => c.id === suggestions.categoryId) && !form.getFieldState('categoryId').isDirty) {
                    form.setValue('categoryId', suggestions.categoryId, { shouldValidate: true });
                }
                if (suggestions.accountId && activeAccounts.some(a => a.id === suggestions.accountId) && !form.getFieldState('accountId').isDirty) {
                    form.setValue('accountId', suggestions.accountId, { shouldValidate: true });
                }
                if (suggestions.tagIds && !form.getFieldState('tagIds').isDirty) {
                    const validTagIds = suggestions.tagIds.filter(id => activeTags.some(t => t.id === id));
                    if (validTagIds.length > 0) form.setValue('tagIds', validTagIds, { shouldValidate: true });
                }
                
                if (suggestions.description && suggestions.description !== debouncedDescription && !form.getFieldState('description').isDirty) {
                    form.setValue('description', suggestions.description, { shouldValidate: true });
                }
            } catch (error) {
                console.error("AI suggestion failed:", error);
            }
        });
    }, [debouncedDescription, debouncedCategoryId, debouncedTagIds, form, activeCategories, activeTags, activeAccounts, isAiSuggestionEnabled, isEditMode]);

    const isDescriptionRequired = userProfile?.expenseFieldSettings?.isDescriptionRequired ?? false;
    const isTagRequired = userProfile?.expenseFieldSettings?.isTagRequired ?? false;
    const isCategoryRequired = userProfile?.expenseFieldSettings?.isCategoryRequired ?? true;
    
    const fieldOrder = userProfile?.transactionFieldOrder || ['description', 'accountId', 'categoryId', 'tagIds'];
    let visibleFields = userProfile?.expenseFieldSettings?.visibleFields || ['description', 'accountId', 'categoryId', 'tagIds'];

    const [quickAdd, setQuickAdd] = useState<{ type: QuickAddType; name: string; open: boolean }>({ type: 'Tag', name: '', open: false });

    const selectItem = (type: QuickAddType, itemId: string) => {
        if (type === 'Category') {
            form.setValue('categoryId', itemId, { shouldValidate: true, shouldDirty: true });
        } else {
            form.setValue('tagIds', [...new Set([...(form.getValues('tagIds') || []), itemId])], { shouldValidate: true, shouldDirty: true });
        }
    };

    const handleQuickAdd = async (type: QuickAddType, name: string, icon: string): Promise<string | undefined> => {
        if (!user || !firestore) return;

        const isSameName = (item: Category | Tag) => item.name.toLowerCase() === name.toLowerCase();
        const existing = (type === 'Category' ? activeCategories : activeTags).find(isSameName);
        if (existing) {
            selectItem(type, existing.id);
            toast({ title: `${type} already exists`, description: `"${existing.name}" is selected.` });
            return existing.id;
        }
        if ((type === 'Category' ? categories : tags).some(isSameName)) {
            toast({ variant: 'destructive', title: `Duplicate ${type}`, description: `"${name}" is archived. Restore it in Profile to use it again.` });
            return undefined;
        }

        const ref = collection(firestore, `users/${user.uid}/${type === 'Category' ? 'categories' : 'tags'}`);
        if (navigator.onLine === false) {
            toast({ variant: 'destructive', title: "You're offline", description: `A new ${type.toLowerCase()} needs a connection. You can save the entry without it for now.` });
            return undefined;
        }
        try {
            const newDocRef = doc(ref);
            const docId = newDocRef.id;
            await setDocumentNonBlocking(newDocRef, { id: docId, name, icon, userId: user.uid, status: 'active' });
            toast({ title: `${type} Added` });
            selectItem(type, docId);
            return docId;
        } catch (error) {
            toast({ variant: 'destructive', title: `Error Adding ${type}` });
            return undefined;
        }
    };

    const formFields: Record<string, React.ReactNode> = {
        description: (
            <FormField key="description" control={form.control} name="description" render={({ field }) => (
                <FormItem>
                    <FloatingLabelInput label={`Description${isDescriptionRequired ? ' *' : ''}`} id="description" {...field} value={field.value ?? ''} className={cn(isSuggesting && 'animate-pulse border-primary/50')} />
                    <FormMessage />
                </FormItem>
            )} />
        ),
        accountId: (
             <FormField key="accountId" control={form.control} name="accountId" render={({ field }) => (
                <FormItem>
                    <FloatingLabelSelect label="Account *" id="accountId" onValueChange={field.onChange} value={field.value}>
                        {activeAccounts?.map(acc => (
                            <SelectItem key={acc.id} value={acc.id}><div className="flex items-center">{renderIcon(acc.icon)}{acc.name}</div></SelectItem>
                        ))}
                    </FloatingLabelSelect>
                    <FormMessage />
                </FormItem>
            )} />
        ),
        categoryId: (
            <FormField key="categoryId" control={form.control} name="categoryId" render={({ field }) => (
                <FormItem>
                    <FloatingLabelSelect label={`Category${isCategoryRequired ? ' *' : ''}`} id="categoryId" value={field.value} onValueChange={(value) => value === CREATE_CATEGORY ? setQuickAdd({ type: 'Category', name: '', open: true }) : field.onChange(value)}>
                        <SelectItem value={CREATE_CATEGORY} className="text-primary"><div className="flex items-center"><PlusCircle className="mr-2 h-4 w-4" />Create new category</div></SelectItem>
                        <SelectItem value="__none__">No Category</SelectItem>
                        {activeCategories?.map(cat => (
                            <SelectItem key={cat.id} value={cat.id}><div className="flex items-center">{renderIcon(cat.icon)}{cat.name}</div></SelectItem>
                        ))}
                    </FloatingLabelSelect>
                    <QuickPickButtons items={commonCategories.filter(category => category.id !== field.value)} onPick={field.onChange} />
                    <FormMessage />
                    {!isEditMode && isTransferCategory(activeCategories.find(category => category.id === field.value)) && (
                        <DebtFields form={form} isIncome={transactionType === 'income'} />
                    )}
                </FormItem>
            )} />
        ),
        tagIds: (
            <FormField key="tagIds" control={form.control} name="tagIds" render={({ field }) => (
                <FormItem>
                    <TagCombobox field={field} tags={activeTags} commonTags={commonTags} onCreate={(name) => setQuickAdd({ type: 'Tag', name, open: true })} isRequired={isTagRequired} isSuggesting={isSuggesting} />
                    <FormMessage />
                </FormItem>
            )} />
        )
    }

    return (
        <Form {...form}>
            <form id={id} onSubmit={onSubmit} className="space-y-4" onClick={(e) => e.stopPropagation()} onPointerDown={(e) => e.stopPropagation()}>
                <FormField control={form.control} name="type" render={({ field }) => (
                    <FormItem><FormControl>
                        <RadioGroup onValueChange={field.onChange} defaultValue={field.value} className="grid grid-cols-2 gap-4">
                            <FormItem><Label className={cn("flex flex-col items-center justify-between rounded-md border-2 bg-popover p-4 hover:bg-accent hover:text-accent-foreground text-base cursor-pointer transition-all", field.value === 'expense' ? "border-destructive text-destructive bg-destructive/5" : "border-muted")}><RadioGroupItem value="expense" className="sr-only" /><span>Cash Out</span></Label></FormItem>
                            <FormItem><Label className={cn("flex flex-col items-center justify-between rounded-md border-2 bg-popover p-4 hover:bg-accent hover:text-accent-foreground text-base cursor-pointer transition-all", field.value === 'income' ? "border-green-600 text-green-600 bg-green-600/5" : "border-muted")}><RadioGroupItem value="income" className="sr-only" /><span>Cash In</span></Label></FormItem>
                        </RadioGroup>
                    </FormControl><FormMessage /></FormItem>
                )} />
                <FormField control={form.control} name="date" render={({ field }) => (
                    <FormItem><DateTimePicker field={field} /><FormMessage /></FormItem>
                )} />
                <FormField control={form.control} name="amount" render={({ field }) => (
                    <FormItem><FloatingLabelInput label="Amount *" id="amount" type="number" inputMode="decimal" {...field} value={field.value ?? ''} className={cn('font-bold', transactionType === 'expense' ? 'text-destructive' : 'text-green-600')} /><FormMessage /></FormItem>
                )} />
                {fieldOrder.filter(f => visibleFields.includes(f)).map(fieldName => formFields[fieldName])}
            </form>
            <QuickAddItemDialog
                type={quickAdd.type}
                initialName={quickAdd.name}
                open={quickAdd.open}
                onOpenChange={(open) => setQuickAdd(current => ({ ...current, open }))}
                onSave={(name, icon) => handleQuickAdd(quickAdd.type, name, icon)}
            />
        </Form>
    );
}

export function AddExpenseDialog({ children, expenseToEdit, initialType, onSaveSuccess, open: externalOpen, onOpenChange: externalOnOpenChange }: { children: React.ReactNode, expenseToEdit?: EnrichedExpense, initialType?: 'income' | 'expense'; onSaveSuccess?: () => void; open?: boolean; onOpenChange?: (open: boolean) => void; }) {
    const [internalOpen, setInternalOpen] = useState(false);
    const isOpen = externalOpen !== undefined ? externalOpen : internalOpen;
    const setOpen = externalOnOpenChange !== undefined ? externalOnOpenChange : setInternalOpen;

    const { form, onFinalSubmit, onSaveAndNewSubmit, handleDelete, loadingState, isEditMode, formId, accounts, categories, tags, recentExpenses, isDirty } = useExpenseForm({ setOpen, expenseToEdit, initialType, open: isOpen, onSaveSuccess });

    return (
        <Dialog open={isOpen} onOpenChange={setOpen}>
            {children && <DialogTrigger asChild>{children}</DialogTrigger>}
            <DialogContent 
                className="sm:max-w-md w-[calc(100%-2rem)] flex flex-col max-h-[90vh] rounded-[24px]" 
                onOpenAutoFocus={(e) => e.preventDefault()}
                // A stray tap next to the form must not throw away what was typed. Cancel and X still close it.
                onInteractOutside={(e) => { if (isDirty) e.preventDefault(); }}
                onClick={(e) => e.stopPropagation()}
                onPointerDown={(e) => e.stopPropagation()}
            >
                <DialogHeader><DialogTitle className="font-headline">{isEditMode ? 'Edit Transaction' : 'Add a New Transaction'}</DialogTitle></DialogHeader>
                <div className="flex-1 overflow-y-auto -mx-6 px-6">
                    <ExpenseForm 
                        form={form} 
                        onSubmit={onFinalSubmit} 
                        id={formId} 
                        accounts={accounts || []} 
                        categories={categories || []} 
                        tags={tags || []} 
                        recentExpenses={recentExpenses}
                        isEditMode={isEditMode}
                    />
                </div>
                <DialogFooter className="w-full pt-4">
                    {isEditMode ? (
                        <div className="flex items-center justify-between w-full">
                            <AlertDialog>
                                <AlertDialogTrigger asChild>
                                    <Button type="button" variant="destructive" disabled={loadingState !== 'idle'}>
                                        {loadingState === 'delete' ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Trash2 className="mr-2 h-4 w-4" />}
                                        Delete
                                    </Button>
                                </AlertDialogTrigger>
                                <AlertDialogContent className="rounded-[24px]" onClick={(e) => e.stopPropagation()}>
                                    <AlertDialogHeader><AlertDialogTitle>Are you sure?</AlertDialogTitle><AlertDialogDescription>This action cannot be undone.</AlertDialogDescription></AlertDialogHeader>
                                    <AlertDialogFooter><AlertDialogCancel>Cancel</AlertDialogCancel><AlertDialogAction onClick={handleDelete} className="bg-destructive">Delete</AlertDialogAction></AlertDialogFooter>
                                </AlertDialogContent>
                            </AlertDialog>
                            <Button type="submit" form={formId} disabled={loadingState !== 'idle'} className="min-w-[120px] text-[14px]">
                                {loadingState === 'save' ? <><Loader2 className="mr-2 h-4 w-4 animate-spin" />Saving...</> : 'Save Changes'}
                            </Button>
                        </div>
                    ) : (
                        <div className="grid grid-cols-3 gap-2 w-full">
                            <DialogClose asChild><Button type="button" variant="outline" className="w-full text-[14px] px-1">Cancel</Button></DialogClose>
                            <Button type="button" onClick={onSaveAndNewSubmit} disabled={loadingState !== 'idle'} variant="outline" className="w-full text-[14px] border-primary text-primary px-1">{loadingState === 'saveAndNew' ? <Loader2 className="h-4 w-4 animate-spin" /> : 'Save & New'}</Button>
                            <Button type="submit" form={formId} disabled={loadingState !== 'idle'} className="w-full text-[14px] px-1">{loadingState === 'save' ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : 'Save'}</Button>
                        </div>
                    )}
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}

function useExpenseForm({ setOpen, expenseToEdit, initialType, open, onSaveSuccess }: { setOpen: (open: boolean) => void; expenseToEdit?: EnrichedExpense; initialType?: 'income' | 'expense'; open: boolean; onSaveSuccess?: () => void; }) {
    const { toast } = useToast();
    const [loadingState, setLoadingState] = useState<'idle' | 'save' | 'saveAndNew' | 'delete'>('idle');
    const { user } = useUser();
    const firestore = useFirestore();
    const formId = useMemo(() => `expense-form-${Math.random().toString(36).substring(7)}`, []);
    const isEditMode = !!expenseToEdit;

    const userProfileRef = useMemoFirebase(() => user ? doc(firestore, 'users', user.uid) : null, [user, firestore]);
    const { data: userProfile } = useDoc<UserProfile>(userProfileRef);
    const userCategoriesQuery = useMemoFirebase(() => user ? query(collection(firestore, `users/${user.uid}/categories`), orderBy('name', 'asc')) : null, [user, firestore]);
    const userAccountsQuery = useMemoFirebase(() => user ? query(collection(firestore, `users/${user.uid}/accounts`), orderBy('name', 'asc')) : null, [user, firestore]);
    const userTagsQuery = useMemoFirebase(() => user ? query(collection(firestore, `users/${user.uid}/tags`), orderBy('name', 'asc')) : null, [user, firestore]);

    const { data: categories } = useCollection<Category>(userCategoriesQuery);
    const { data: accounts } = useCollection<Account>(userAccountsQuery);
    const { data: tags } = useCollection<Tag>(userTagsQuery);

    // Only while the form is open. This is the query the Transactions list starts with, so there it costs nothing extra.
    const recentExpensesQuery = useMemoFirebase(() => user && open ? query(collection(firestore, `users/${user.uid}/expenses`), orderBy('date', 'desc'), limit(RECENT_EXPENSES)) : null, [user, firestore, open]);
    const { data: recentExpenses } = useCollection<Expense>(recentExpensesQuery);

    const transferCategoryIds = useMemo(() => (categories || []).filter(isTransferCategory).map(category => category.id), [categories]);
    const expenseSchema = useMemo(
        () => createExpenseSchema(userProfile?.expenseFieldSettings, isEditMode ? [] : transferCategoryIds),
        [userProfile?.expenseFieldSettings, isEditMode, transferCategoryIds]
    );
    const getNewFormValues = useCallback((keepDate?: Date, keepAccount?: string) => ({
        type: initialType || 'expense', amount: undefined, date: keepDate || new Date(),
        accountId: keepAccount || userProfile?.expenseFieldSettings?.defaultAccountId || '',
        categoryId: '', description: '', tagIds: [], addToDebts: false, debtPerson: '',
    }), [initialType, userProfile]);
    
    const form = useForm<z.infer<typeof expenseSchema>>({ resolver: zodResolver(expenseSchema), defaultValues: getNewFormValues() });
    
    const { isDirty } = form.formState;
    const isDirtyRef = React.useRef(isDirty);
    isDirtyRef.current = isDirty;
    const wasOpen = React.useRef(false);
    // Stays set after a save that closes the form, so a second tap while it closes can't save twice.
    const isSubmitting = React.useRef(false);

    useEffect(() => {
        const justOpened = open && !wasOpen.current;
        wasOpen.current = open;
        if (justOpened) {
            isSubmitting.current = false;
            setLoadingState('idle');
        }
        // The profile and the entry can update while the form is open. That must not undo what was typed.
        if (open && !justOpened && isDirtyRef.current) {
            const { accountId } = getNewFormValues();
            if (!isEditMode && accountId && !form.getValues('accountId')) form.setValue('accountId', accountId);
            return;
        }
        if (open) {
            if (isEditMode && expenseToEdit) form.reset({ type: expenseToEdit.type, amount: expenseToEdit.amount, date: expenseToEdit.date, accountId: expenseToEdit.account?.id || '', categoryId: expenseToEdit.category?.id || '', description: expenseToEdit.description || '', tagIds: expenseToEdit.tags?.map(t => t.id) || [] });
            else form.reset(getNewFormValues());
        }
    }, [open, isEditMode, expenseToEdit, form, getNewFormValues]);

    // Firestore shows a write in the app at once and sends it when there is a connection, so the form
    // doesn't wait for the server.
    const sendInBackground = (batch: WriteBatch, uid: string, forget: () => void) => {
        commitBatchNonBlocking(batch, `users/${uid}/expenses`)
            .catch(() => toast({ variant: 'destructive', title: 'Not saved', description: 'The server did not accept the last change, so it was undone.' }))
            .finally(forget);
    };
    const offlineNote = () => navigator.onLine === false ? "You're offline. It will sync when you're back online." : undefined;

    const handleTransactionSave = (formValues: z.infer<typeof expenseSchema>) => {
        const { addToDebts, debtPerson, ...values } = formValues;
        if (!firestore || !user || !categories || !accounts) return false;
        try {
            const batch = writeBatch(firestore);
            const expenseRef = isEditMode ? doc(firestore, `users/${user.uid}/expenses`, expenseToEdit!.id) : doc(collection(firestore, `users/${user.uid}/expenses`));
            
            const amountChange = values.type === 'income' ? values.amount : -values.amount;

            if (isEditMode && expenseToEdit) {
                const oldAmountChange = expenseToEdit.type === 'income' ? expenseToEdit.amount : -expenseToEdit.amount;
                const accountRef = doc(firestore, `users/${user.uid}/accounts`, values.accountId);
                if (expenseToEdit.account?.id === values.accountId) {
                    batch.update(accountRef, { balance: increment(amountChange - oldAmountChange) });
                } else if (expenseToEdit.account?.id) {
                    const oldAccountRef = doc(firestore, `users/${user.uid}/accounts`, expenseToEdit.account.id);
                    batch.update(oldAccountRef, { balance: increment(-oldAmountChange) });
                    batch.update(accountRef, { balance: increment(amountChange) });
                }
            } else {
                batch.update(doc(firestore, `users/${user.uid}/accounts`, values.accountId), { balance: increment(amountChange) });
            }

            const finalData = { 
                ...values, 
                id: expenseRef.id, 
                userId: user.uid, 
                updatedAt: serverTimestamp(),
                createdAt: isEditMode ? expenseToEdit!.createdAt : serverTimestamp()
            };
            
            if (isEditMode) {
                batch.update(expenseRef, finalData);
            } else {
                batch.set(expenseRef, finalData);
            }

            // If this new expense carries a tag linked to a shared space, mirror it
            // in as part of the same atomic batch. Create-only, one-way, point-in-time
            // — edits/deletes here don't propagate (see LinkTagToSharedSpaceDialog).
            const linkedSpaceIds = !isEditMode && values.type === 'expense' ? getLinkedSpaceIds(values.tagIds, tags || []) : [];
            linkedSpaceIds.forEach((spaceId) => {
                addExpenseMirrorToBatch(batch, firestore, spaceId, {
                    id: expenseRef.id,
                    userId: user.uid,
                    amount: values.amount,
                    description: values.description,
                    date: values.date,
                });
            });

            // Saved together with the entry, so there is never one without the other. Later edits or
            // deletes of the entry leave the debt record alone.
            const debt: NewDebt | undefined = !isEditMode && addToDebts && transferCategoryIds.includes(values.categoryId) ? {
                personName: debtPerson.trim(),
                type: values.type === 'income' ? 'borrowed' : 'lent',
                amount: values.amount,
                description: values.description,
                date: values.date,
            } : undefined;
            if (debt) batch.set(doc(firestore, `users/${user.uid}/debts`, expenseRef.id), newDebtDocument(user.uid, expenseRef.id, debt));

            const forget = rememberPendingExpense(user.uid, expenseRef.id, {
                isNew: !isEditMode,
                values: values as PendingExpenseValues,
                ...(isEditMode ? {} : { linkedSpaceIds, debt }),
            });
            sendInBackground(batch, user.uid, forget);
            toast({ title: isEditMode ? 'Transaction Updated' : 'Transaction Added', description: [debt && `Added to Debts: ${debt.personName}.`, offlineNote()].filter(Boolean).join(' ') || undefined });
            onSaveSuccess?.();
            return true;
        } catch (e) {
            toast({ variant: 'destructive', title: 'Error Saving' });
            return false;
        }
    }

    const submitOnce = (action: 'save' | 'saveAndNew', onSaved: (values: z.infer<typeof expenseSchema>) => void) => async (e?: React.BaseSyntheticEvent) => {
        e?.preventDefault();
        if (isSubmitting.current) return;
        isSubmitting.current = true;
        let isClosing = false;
        await form.handleSubmit((values) => {
            if (!handleTransactionSave(values)) return;
            isClosing = action === 'save';
            if (isClosing) setLoadingState('save');
            onSaved(values);
        })(e);
        if (!isClosing) isSubmitting.current = false;
    };
    const onFinalSubmit = submitOnce('save', () => setOpen(false));
    const onSaveAndNewSubmit = submitOnce('saveAndNew', (v) => form.reset(getNewFormValues(v.date, v.accountId)));
    
    const handleDelete = () => {
        if (!firestore || !user || !expenseToEdit || !accounts || isSubmitting.current) return;
        isSubmitting.current = true;
        setLoadingState('delete');
        try {
            const batch = writeBatch(firestore);
            const amountReversal = expenseToEdit.type === 'income' ? -expenseToEdit.amount : expenseToEdit.amount;
            batch.delete(doc(firestore, `users/${user.uid}/expenses`, expenseToEdit.id));
            if (expenseToEdit.account?.id) {
                batch.update(doc(firestore, `users/${user.uid}/accounts`, expenseToEdit.account.id), { balance: increment(amountReversal) });
            }
            sendInBackground(batch, user.uid, rememberPendingExpense(user.uid, expenseToEdit.id, { isNew: false, values: null }));
            setOpen(false);
            onSaveSuccess?.();
        } catch (e) {
            toast({ variant: 'destructive', title: 'Error Deleting Transaction' });
            isSubmitting.current = false;
            setLoadingState('idle');
        }
    }

    return { form, onFinalSubmit, onSaveAndNewSubmit, handleDelete, loadingState, isEditMode, formId, accounts: accounts || [], categories: categories || [], tags: tags || [], recentExpenses: recentExpenses || NO_EXPENSES, isDirty };
}