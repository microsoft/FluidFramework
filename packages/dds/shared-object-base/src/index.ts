/*!
 * Copyright (c) Microsoft Corporation and contributors. All rights reserved.
 * Licensed under the MIT License.
 */

export { type ISharedObjectHandle, isISharedObjectHandle } from "./handle.js";
export { FluidSerializer, type IFluidSerializer } from "./serializer.js";
export {
	SharedObject,
	SharedObjectCore,
	type ISharedObjectKind,
	type SharedObjectKind,
	type SharedObjectKindAlpha,
	type SharedObjectTransport,
	createSharedObjectKind,
	createSharedObjectKindAlpha,
	type SharedObjectKey,
} from "./sharedObject.js";
export type { ISharedObject, ISharedObjectEvents } from "./types.js";
export {
	createSingleBlobSummary,
	makeHandlesSerializable,
	parseHandles,
	serializeHandles,
	bindHandles,
	type IChannelView,
} from "./utils.js";
export { ValueType } from "./valueType.js";
export {
	type SharedKernel,
	thisWrap,
	type KernelArgs,
	makeSharedObjectKind,
	type SharedKernelFactory,
	type FactoryOut,
	type SharedObjectOptions,
	type SharedKernelMessageCollection,
	type SharedKernelConfiguration,
	type SharedKernelConfigurationFactory,
	type SharedKernelConfigurationFactoryArgs,
	mergeAPIs,
} from "./sharedObjectKernel.js";
export { makeSharedKernelConfiguration } from "./channelConfigurationDeltaHandler.js";
export type {
	ChannelConfiguration,
	ChannelConfigurationState,
	ChannelConfigurationDefinition,
	ChannelConfigurationFacet,
	ChannelConfigurationChange,
	ChannelConfigurationChangeContext,
	ChannelConfigurationDetachedContext,
	ChannelConfigurationAttachedContext,
	ChannelConfigurationEvents,
	ConfigurationChangeResult,
} from "./channelConfiguration.js";
export {
	dataStoreRegistryFromIterable,
	defineDataStore,
	sharedObjectRegistryFromIterable,
} from "./dataStoreKind.js";
export { makeStubDataStoreKind } from "./stubSharedObject.js";
export type {
	DataStoreOptions,
	SharedObjectCreator,
	SharedObjectRegistry,
	DataStoreContext,
} from "./dataStoreKind.js";
