"use client";

import { createContext, useContext } from "react";
import type { GalleryImage } from "@/lib/message-image-gallery";

/** Returns the current chat's image sequence (stable reference; read on click, not on render). */
export type ImageGallerySource = () => readonly GalleryImage[];

const ImageGalleryContext = createContext<ImageGallerySource | null>(null);

/**
 * Provider for the message-image gallery. The getter is stable across renders:
 * image previews read it only when clicked, so streaming transcript updates do
 * not re-render every image button.
 */
export function ImageGalleryProvider({ getImages, children }: { getImages: ImageGallerySource; children: React.ReactNode }) {
  return <ImageGalleryContext.Provider value={getImages}>{children}</ImageGalleryContext.Provider>;
}

export function useImageGallery(): ImageGallerySource | null {
  return useContext(ImageGalleryContext);
}