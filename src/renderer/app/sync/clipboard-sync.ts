import { createElement, setDataset, setHidden, setTextContent } from "../dom";
import { createClipboardRow } from "../views/clipboard-view";
import type { ViewSyncContext } from "./view-sync-context";

export function syncClipboardSurface(context: ViewSyncContext) {
  const promptLayer = context.app.querySelector<HTMLButtonElement>(".clipboard-prompt-layer");
  const promptText = context.app.querySelector<HTMLElement>(".clipboard-prompt-text");
  const clipboardLayer = context.app.querySelector<HTMLElement>(".clipboard-layer");
  const clipboardList = context.app.querySelector<HTMLElement>(".clipboard-list");
  const clipboardConfirmPanel = context.app.querySelector<HTMLElement>(".clipboard-confirm-panel");
  const clipboardConfirmPreview = context.app.querySelector<HTMLElement>(".clipboard-confirm-preview");
  const clipboardConfirmTime = context.app.querySelector<HTMLElement>(".clipboard-confirm-time");
  const clipboardClearButton = context.app.querySelector<HTMLButtonElement>(".clipboard-clear-button");
  const deleteDialog = context.app.querySelector<HTMLElement>(".clipboard-delete-dialog");
  const deletePreview = context.app.querySelector<HTMLElement>(".clipboard-delete-preview");

  if (
    !promptLayer ||
    !promptText ||
    !clipboardLayer ||
    !clipboardList ||
    !clipboardConfirmPanel ||
    !clipboardConfirmPreview ||
    !clipboardConfirmTime ||
    !clipboardClearButton ||
    !deleteDialog ||
    !deletePreview
  ) {
    return;
  }

  setTextContent(promptText, context.getClipboardPreviewText());
  setHidden(promptLayer, !context.clipboardPromptVisible || context.mode !== "clipboard-prompt");
  setHidden(clipboardLayer, context.mode !== "clipboard" && context.app.dataset.returningFromClipboard !== "true");
  const pendingItem = context.getPendingClipboardItem();
  const acceptedItem = context.getAcceptedClipboardItem();
  const acceptedReady = Boolean(acceptedItem && !context.clipboardAccepting);
  const showClipboardConfirmPanel = Boolean(pendingItem || context.clipboardAccepting || acceptedItem) && context.mode === "clipboard";
  const visibleClipboardItems = acceptedItem
    ? context.clipboardSnapshot.items.filter((item) => item.id !== acceptedItem.id && item.text !== acceptedItem.text)
    : context.clipboardSnapshot.items;
  const shouldMoveListWithContractingPanel = context.clipboardAccepting && visibleClipboardItems.length > 0;
  setHidden(clipboardConfirmPanel, !showClipboardConfirmPanel);
  setTextContent(clipboardConfirmPreview, pendingItem?.preview || acceptedItem?.preview || context.clipboardAcceptPreview || "");
  setTextContent(
    clipboardConfirmTime,
    acceptedItem || pendingItem ? context.formatClipboardTime((acceptedItem || pendingItem)?.copiedAt || Date.now()) : ""
  );
  setDataset(clipboardConfirmPanel, {
    accepting: context.clipboardAccepting || acceptedReady ? "true" : "false",
    contracting: context.clipboardAccepting ? "true" : "false",
    ready: acceptedReady ? "true" : "false"
  });
  if (acceptedReady) {
    setDataset(clipboardConfirmPanel, { action: "clipboard-copy", clipboardId: acceptedItem?.id || "" });
  } else {
    delete clipboardConfirmPanel.dataset.action;
    delete clipboardConfirmPanel.dataset.clipboardId;
  }
  setDataset(clipboardList, {
    accepting: context.clipboardAccepting && !shouldMoveListWithContractingPanel ? "true" : "false",
    contractingBelow: shouldMoveListWithContractingPanel ? "true" : "false"
  });
  setHidden(
    clipboardList,
    (context.clipboardAccepting && !shouldMoveListWithContractingPanel) ||
      (Boolean(pendingItem) && context.mode === "clipboard" && !acceptedReady && !shouldMoveListWithContractingPanel)
  );
  setHidden(clipboardClearButton, (Boolean(pendingItem) && context.mode === "clipboard") || context.clipboardAccepting);

  const clipboardListNextKey = [
    acceptedItem ? "with-accepted-row" : "normal",
    visibleClipboardItems.map((item) => `${item.id}:${item.copiedAt}:${item.preview}`).join("|"),
    !visibleClipboardItems.length && !context.clipboardAccepting && !acceptedReady ? "empty" : ""
  ].join("::");

  if (context.clipboardListRenderKey !== clipboardListNextKey) {
    context.clipboardListRenderKey = clipboardListNextKey;
    clipboardList.replaceChildren(
      ...visibleClipboardItems.map((item, index) => createClipboardRow(item, index + (acceptedItem ? 1 : 0), context.formatClipboardTime))
    );

    if (!visibleClipboardItems.length && !context.clipboardAccepting && !acceptedReady) {
      clipboardList.append(
        createElement("div", {
          className: "clipboard-empty",
          text: "No clipboard records"
        })
      );
    }
  }
  if (context.mode !== "clipboard" || (context.clipboardDeleteDialogItemId && !context.getClipboardItemById(context.clipboardDeleteDialogItemId))) {
    context.clipboardDeleteDialogItemId = "";
  }

  const deleteItem = context.getClipboardItemById(context.clipboardDeleteDialogItemId);
  setHidden(deleteDialog, !deleteItem || context.mode !== "clipboard");
  setTextContent(deletePreview, deleteItem?.preview || "");
}
