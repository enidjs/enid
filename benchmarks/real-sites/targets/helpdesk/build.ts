/** The reference build: what a newcomer's agent would propose from the docs, written out. */
import { type Builder, type Instance, link, page, part, retitle, text } from "../../src/builder";
import type { Target } from "../../src/target";
import { checks } from "./checks";

const section = (id: string, children: Instance[]) =>
  part(id, "box@1", { as: "section", width: "narrow", padding: "xl" }, [part(`${id}-stack`, "stack@1", { gap: "lg" }, children)]);
const ticket = (fields: string[]) =>
  part("ticket-one", "record@1", {
    collection: "tickets",
    id: { $param: "id" },
    title: { $field: "subject" },
    fields: fields.map((field) => ({ field })),
    missing: "This ticket is not here, or it is not yours.",
  });
const own = { create: "own", read: "own" };

async function customersAsk(b: Builder) {
  await b.publish("Customers open tickets and follow their own", [
    ...retitle("home", "Lantern Support", "Help with Lantern, from people."),
    { op: "removeInstance", nodeId: "home", instanceId: "intro" },
    {
      op: "addInstance",
      nodeId: "home",
      parentId: null,
      slot: "main",
      index: 0,
      instance: section("start", [
        text("start-title", "Lantern Support", { as: "h1", size: "2xl" }),
        part("start-tickets", "button@1", { label: "Your tickets", href: "/tickets" }),
      ]),
    },
    {
      op: "createNode",
      nodeId: "collection:tickets",
      type: "collection",
      data: {
        name: "tickets",
        label: "Tickets",
        fields: {
          subject: { type: "text", label: "Subject", personal: false },
          details: { type: "longtext", label: "Details" },
          urgency: {
            type: "enum",
            label: "Urgency",
            options: ["Low", "Normal", "Urgent"].map((label) => ({ value: label.toLowerCase(), label })),
          },
        },
        access: { visitor: { ...own, update: "own" } },
      },
    },
    {
      op: "createNode",
      nodeId: "form:ticket",
      type: "form",
      data: {
        title: "Ask for help",
        collection: "tickets",
        steps: [{ id: "ticket", fields: ["subject", "details", "urgency"].map((field) => ({ field, required: true })) }],
        submitLabel: "Open a ticket",
      },
    },
    ...page("tickets", "/tickets", {
      title: "Your tickets",
      noindex: true,
      slots: {
        main: [
          section("tickets", [
            text("tickets-title", "Your tickets", { as: "h1", size: "2xl" }),
            part("tickets-list", "list@1", {
              collection: "tickets",
              mine: true,
              primary: { $field: "subject" },
              secondary: [{ $field: "urgency" }],
              link: "/tickets/:id",
              empty: "No tickets yet.",
            }),
            part("tickets-new", "form@1", { form: "form:ticket", owner: "visitor" }),
          ]),
        ],
      },
    }),
    ...page("ticket", "/tickets/:id", {
      title: "Your ticket",
      noindex: true,
      slots: { main: [section("ticket", [ticket(["details", "urgency"]), link("ticket-back", "All your tickets", "/tickets")])] },
    }),
  ]);
}

async function staffWork(b: Builder) {
  await b.publish("Each ticket has a status and an assignee", [
    {
      op: "setField",
      nodeId: "collection:tickets",
      path: ["fields", "status"],
      value: {
        type: "enum",
        label: "Status",
        options: ["Open", "Waiting", "Solved"].map((label) => ({ value: label.toLowerCase(), label })),
        setBy: "staff",
        startsAs: "open",
      },
    },
    {
      op: "setField",
      nodeId: "collection:tickets",
      path: ["fields", "assignee"],
      value: { type: "text", label: "Assignee", personal: false, setBy: "staff" },
    },
    { op: "removeInstance", nodeId: "ticket", instanceId: "ticket-one" },
    {
      op: "addInstance",
      nodeId: "ticket",
      parentId: "ticket-stack",
      slot: "children",
      index: 0,
      instance: ticket(["status", "details", "urgency"]),
    },
  ]);
  b.blocked("Staff change a ticket", "No operator API route, action, or staff screen changes a record: staff only read them.");
  b.blocked("Staff see who wrote a ticket", "The staff screen and GET /_enid/api/records do not name the customer a record belongs to.");
}

async function theyTalk(b: Builder) {
  await b.publish("Customers reply on their own tickets", [
    {
      op: "createNode",
      nodeId: "collection:replies",
      type: "collection",
      data: {
        name: "replies",
        label: "Replies",
        fields: {
          ticket: { type: "reference", label: "Ticket", collection: "tickets" },
          body: { type: "longtext", label: "Reply", personal: false },
        },
        access: { visitor: own },
      },
    },
    {
      op: "createNode",
      nodeId: "form:reply",
      type: "form",
      data: {
        title: "Reply",
        collection: "replies",
        steps: [
          {
            id: "reply",
            fields: [
              { field: "ticket", required: true },
              { field: "body", required: true },
            ],
          },
        ],
        submitLabel: "Send reply",
      },
    },
    {
      op: "addInstance",
      nodeId: "ticket",
      parentId: "ticket-stack",
      slot: "children",
      index: 1,
      instance: part("ticket-replies", "list@1", {
        collection: "replies",
        mine: true,
        primary: { $field: "body" },
        where: { ticket: { $param: "id" } },
        title: "Replies",
        empty: "No replies yet.",
      }),
    },
    {
      op: "addInstance",
      nodeId: "ticket",
      parentId: "ticket-stack",
      slot: "children",
      index: 2,
      instance: part("ticket-reply", "form@1", { form: "form:reply", owner: "visitor", set: { ticket: { $param: "id" } } }),
    },
  ]);
  b.blocked("Staff reply to a customer", "Staff cannot create a record, and a customer reads only records they own.");
  await b.attempt("A screenshot on a ticket", "Tickets take a screenshot", [
    {
      op: "setField",
      nodeId: "collection:tickets",
      path: ["fields", "screenshot"],
      value: { type: "image", label: "Screenshot" },
    },
  ]);
  await b.publish("A help page for everyone", [
    ...page("help", "/help", {
      title: "Help",
      description: "Answers, and what we already know about.",
      slots: { main: [section("help", [text("help-title", "Help", { as: "h1", size: "2xl" })])] },
    }),
  ]);
  await b.attempt("A list of records everyone may read", "The known issues, for anyone", [
    {
      op: "createNode",
      nodeId: "collection:issues",
      type: "collection",
      data: {
        name: "issues",
        label: "Known issues",
        fields: { title: { type: "text", label: "Title", personal: false } },
        access: { anyone: { read: "all" } },
      },
    },
    {
      op: "addInstance",
      nodeId: "help",
      parentId: "help-stack",
      slot: "children",
      index: 1,
      instance: part("help-issues", "list@1", { collection: "issues", primary: { $field: "title" }, title: "Known issues" }),
    },
  ]);
}

export const helpdesk: Target = {
  name: "Helpdesk with roles",
  template: "app",
  steps: [
    { title: "customers open tickets", build: customersAsk },
    { title: "staff work on them", build: staffWork },
    { title: "they talk, and anyone looks things up", build: theyTalk },
  ],
  checks,
};
