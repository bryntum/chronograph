import { AnyConstructor, MixinAny } from "../class/Mixin.js"
import { NOT_VISITED } from "../graph/WalkDepth.js"
import { CalculationContext, Context, GenericCalculation } from "../primitives/Calculation.js"
import { copyMapInto, MAX_SMI, MIN_SMI } from "../util/Helpers.js"
import { Identifier } from "./Identifier.js"
import { Revision, Scope } from "./Revision.js"
import { Transaction, YieldableValue } from "./Transaction.js"


//---------------------------------------------------------------------------------------------------------------------
export enum EdgeType {
    Normal      = 1,
    Past        = 2
}

/**
 * Enumerates possible values of Quark#selfDependent
 *
 */
export enum SelfDependencyType {
    /**
     * The Quark is self-dependent and will be re-validated automatically on the next transaction
     */
    On = 1,
    /**
     * The Quark is NOT self-dependent and won't be re-validated automatically on the next transaction
     * until some of values it depends on gets changed
     */
    Off = 0,
    /**
     * Backward compatible mode when the quark is treated as self-dependent if it used its proposed
     * value when calculation but the resulting value does not match the proposed one
     */
    Auto = -1
}

// TODO: combine all boolean flags into single SMI bitmap (field & 8 etc)

export type OriginId    = number

let ORIGIN_ID : OriginId    = 0

//---------------------------------------------------------------------------------------------------------------------
export class Quark extends MixinAny(
    [ Map ],
    // the `Map` members are hidden from the Quark type on purpose, so edges are only reachable through `getOutgoing()`
    (base : AnyConstructor<GenericCalculation<Context, any, any, [ CalculationContext<YieldableValue>, ...any[] ]>>) =>

class Quark extends base {

    static new<T extends typeof Quark> (this : T, props? : Partial<InstanceType<T>>) : InstanceType<T> {
        const instance = new this()

        props && Object.assign(instance, props)

        return instance as InstanceType<T>
    }

    identifier      : Identifier        = undefined

    // quark state
    value                   : any       = undefined
    proposedValue           : any       = undefined
    proposedIsPrevious      : boolean   = false
    proposedArguments       : any[]     = undefined
    proposeCount            : number    = 0
    usedProposedOrPrevious  : boolean   = false
    writtenValue            : any       = undefined
    // eof quark state

    previous        : Quark             = undefined
    origin          : Quark             = undefined
    originId        : OriginId          = MIN_SMI

    needToBuildProposedValue    : boolean = false

    edgesFlow       : number = 0
    visitedAt       : number = NOT_VISITED
    visitEpoch      : number = 0

    promise         : Promise<any>      = undefined

    // initialised to keep the hidden class of the quarks stable, a lazily added property slows down the hot paths
    selfDependent   : SelfDependencyType = undefined

    get level () : number {
        return this.identifier.level
    }


    get calculation () : this[ 'identifier' ][ 'calculation' ] {
        return this.identifier.calculation
    }


    get context () : any {
        return this.identifier.context || this.identifier
    }


    forceCalculation () {
        this.edgesFlow = MAX_SMI
    }


    cleanup () {
        this.cleanupCalculation()
    }


    isShadow () : boolean {
        return Boolean(this.origin && this.origin !== this)
    }


    resetToEpoch (epoch : number) {
        this.visitEpoch     = epoch

        this.visitedAt      = NOT_VISITED
        // we were clearing the edgeFlow on epoch change, however see `030_propagation_2.t.ts` for a counter-example
        // TODO needs some proper solution for edgesFlow + walk epoch combination
        if (this.edgesFlow < 0) this.edgesFlow = 0

        this.usedProposedOrPrevious          = false
        // the calculation restarts, the value set by `SetSelfDependent` in the previous attempt does not apply
        this.selfDependent                   = undefined

        this.cleanupCalculation()
        // if there's no value, then generally should be no outgoing edges
        // (which indicates that the value has been used somewhere else)
        // but there might be outgoing "past" edges, created if `HasProposedValue`
        // or similar effect has been used on the identifier
        // if (this.value !== undefined) this.clearOutgoing()

        // the `this.value !== undefined` condition above smells very "monkey-patching"
        // it was probably solving some specific problem in Gantt/SchedulerPro
        // (engine tests seems to pass w/o it)
        // in general, should always clear the outgoing edges on new epoch
        this.clearOutgoing()

        this.promise                        = undefined

        if (this.origin && this.origin === this) {
            // only overwrite the proposed value if the actual value has been already
            // calculated, otherwise keep the proposed value and the arguments as they are. The arguments carry
            // the user intent (e.g. `keepDuration` for a date write) and the dispatcher needs them when the
            // calculation is restarted in a new epoch, for example after a scheduling conflict resolution wrote
            // some fields.
            if (this.value !== undefined) {
                this.proposedValue          = this.value
            }

            this.value                      = undefined
        }
        else {
            this.origin                     = undefined

            this.value                      = undefined
        }

        if (this.identifier.proposedValueIsBuilt && this.proposedValue !== TombStone) {
            this.needToBuildProposedValue   = true
            this.proposedValue              = undefined
        }
    }


    copyFrom (origin : Quark) {
        this.value                  = origin.value
        this.proposedValue          = origin.proposedValue
        this.proposedArguments      = origin.proposedArguments
        this.usedProposedOrPrevious = origin.usedProposedOrPrevious
    }


    clearProperties () {
        this.value                  = undefined
        this.proposedValue          = undefined
        this.proposedArguments      = undefined
        this.writtenValue           = undefined
        this.proposeCount           = 0
    }


    mergePreviousOrigin (latestScope : Scope) {
        const origin                = this.origin

        if (origin !== this.previous) throw new Error("Invalid state")

        this.copyFrom(origin)

        // take over the origin's edges: by reference once a plain Map, copied once while still the origin's own storage
        this.$outgoing              = this.mergeOutgoing(origin.$outgoing || new Map(origin.getOutgoing()), this.getOutgoing(), latestScope)
        if (origin.$outgoingPast !== undefined) this.$outgoingPast = this.mergeOutgoing(origin.$outgoingPast, this.$outgoingPast, latestScope)

        // changing `origin`, but keeping `originId`
        this.origin                 = this

        // detach the retired origin - order matters: its forwarding pointers must be reset before `clearOutgoing()`,
        // so that it empties only the origin's own storage and cannot touch ours
        origin.$outgoing            = undefined
        origin.$outgoingPast        = undefined
        origin.clearOutgoing()
        origin.clearProperties()
    }


    // Folds `own` into `outgoing`, EMPTIES `own` and RETURNS `outgoing` for the caller to adopt as its storage. Edges to
    // identifiers also in `latestScope` are re-pointed to the latest quark, or dropped if it changed origin; others untouched
    mergeOutgoing (outgoing : Map<Identifier, Quark>, own : Map<Identifier, Quark>, latestScope : Scope) : Map<Identifier, Quark> {
        // only identifiers present on both sides matter - iterate the smaller one
        for (const identifier of (latestScope.size < outgoing.size ? latestScope : outgoing).keys()) {
            if (own?.has(identifier)) continue

            const latest            = latestScope.get(identifier), previous = outgoing.get(identifier)

            if (latest && previous) latest.sameOriginAs(previous) ? outgoing.set(identifier, latest) : outgoing.delete(identifier)
        }

        if (own) { copyMapInto(own, outgoing); own.clear() }

        return outgoing
    }


    sameOriginAs (quark : Quark) : boolean {
        return this.originId === quark.originId
    }


    setOrigin (origin : Quark) {
        this.origin     = origin
        this.originId   = origin.originId
    }


    getOrigin () : Quark {
        if (this.origin) return this.origin

        return this.startOrigin()
    }


    startOrigin () : Quark {
        this.originId   = ORIGIN_ID++

        return this.origin = this
    }


    // the storage taken over from the previous quark at compaction, see `mergePreviousOrigin`
    $outgoing           : Map<Identifier, Quark>        = undefined

    getOutgoing () : Map<Identifier, Quark> {
        return this.$outgoing || this as unknown as Map<Identifier, Quark>
    }


    $outgoingPast       : Map<Identifier, Quark>        = undefined

    getOutgoingPast () : Map<Identifier, Quark> {
        if (this.$outgoingPast !== undefined) return this.$outgoingPast

        return this.$outgoingPast = new Map()
    }


    addOutgoingTo (toQuark : Quark, type : EdgeType) {
        const outgoing      = type === EdgeType.Normal ? this.getOutgoing() : this.getOutgoingPast()

        outgoing.set(toQuark.identifier, toQuark)
    }


    clearOutgoing () {
        this.getOutgoing().clear()
        this.$outgoing      = undefined

        if (this.$outgoingPast !== undefined) this.$outgoingPast.clear()
    }


    getValue () : any {
        const origin = this.origin

        return origin === this
            ? this.value
            : origin
                ? origin.getValue()
                : undefined
    }


    setValue (value : any) {
        if (this.origin && this.origin !== this) throw new Error('Can not set value to the shadow entry')

        this.getOrigin().value = value

        // // @ts-ignore
        // if (value !== TombStone) this.identifier.DATA = value
    }


    hasValue () : boolean {
        return this.getValue() !== undefined
    }


    hasProposedValue () : boolean {
        if (this.isShadow()) return false

        return this.hasProposedValueInner()
    }


    hasProposedValueInner () : boolean {
        return this.proposedValue !== undefined
    }


    // Written in this transaction, not a previous value kept as the proposed one
    hasProposedNotPreviousValue () : boolean {
        return this.hasProposedValue() && this.writtenValue !== undefined && !this.proposedIsPrevious
    }


    getProposedValue (transaction : Transaction) : any {
        if (this.needToBuildProposedValue) {
            this.proposedValue              = this.identifier.buildProposedValue.call(this.identifier.context || this.identifier, this.identifier, this, transaction)
            // setting this flag _after_ attempt to build the proposed value, because it might actually throw
            // (if there's a cycle during sync computation, like during `effectiveDirection`)
            // in such case, we need to re-enter this block
            this.needToBuildProposedValue   = false
        }

        return this.proposedValue
    }


    // Perf: shared helper for outgoing edge iteration with shadow chain traversal.
    // Consolidates the 4 callback methods to reduce code duplication and make
    // optimizations apply once. The `lookup` function resolves an identifier to
    // its latest quark; `includePast` controls whether past edges are iterated.
    outgoingInTheFutureHelper (
        lookup : (identifier : Identifier) => Quark,
        forEach : (quark : Quark) => any,
        includePast : boolean
    ) {
        let current : Quark = this

        while (current) {
            for (const outgoing of current.getOutgoing().values()) {
                const latestEntry = lookup(outgoing.identifier)

                if (latestEntry && outgoing.sameOriginAs(latestEntry)) forEach(outgoing)
            }

            if (includePast && current.$outgoingPast !== undefined) {
                for (const outgoing of current.$outgoingPast.values()) {
                    const latestEntry = lookup(outgoing.identifier)

                    if (latestEntry && outgoing.sameOriginAs(latestEntry)) forEach(outgoing)
                }
            }

            if (current.isShadow())
                current     = current.previous
            else
                current     = null
        }
    }


    outgoingInTheFutureCb (revision : Revision, forEach : (quark : Quark) => any) {
        this.outgoingInTheFutureHelper(
            id => revision.getLatestEntryFor(id),
            forEach,
            false
        )
    }


    outgoingInTheFutureAndPastCb (revision : Revision, forEach : (quark : Quark) => any) {
        this.outgoingInTheFutureHelper(
            id => revision.getLatestEntryFor(id),
            forEach,
            true
        )
    }


    outgoingInTheFutureAndPastTransactionCb (transaction : Transaction, forEach : (quark : Quark) => any) {
        this.outgoingInTheFutureHelper(
            id => transaction.getLatestStableEntryFor(id),
            forEach,
            true
        )
    }


    // ignores the "past" edges by design, as they do not form cycles
    outgoingInTheFutureTransactionCb (transaction : Transaction, forEach : (quark : Quark) => any) {
        this.outgoingInTheFutureHelper(
            id => transaction.getLatestEntryFor(id),
            forEach,
            false
        )
    }

}){}

export type QuarkConstructor    = typeof Quark

//---------------------------------------------------------------------------------------------------------------------
export const TombStone = Symbol('Tombstone')
