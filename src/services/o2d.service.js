import pool from "../config/database.js";
import config from "../config/env.js";
import { HTTP_STATUS, ORDER_STAGES } from "../utils/constants.js";
import { emitToUser } from "../utils/socket.js";
import { createNotification } from "./notification.service.js";
import errorLogsService from "./errorLogs.service.js";
import { sendMail } from "./mail.service.js";
import { ForbiddenError, BadRequestError } from "../errors/customErrors.js";
import crypto from "node:crypto";
import {
  addWorkingHours,
  createISTDate,
  dateFormatter,
  formatWorkingDelay,
  formatToIST,
  getISTComponents,
  getPlannedDeliveryAndWeightDate,
  getPlannedDeliveryTargetDate,
  getPlannedIntimationDate,
  getPlannedReceivingDate,
  getVehicleWorkingDelay,
  getWorkingHoursDiff,
  sendNotificationToAccountsTeam,
  sendNotificationToCrm,
  sendNotificationToSalesTeamLead,
  WORK_CONFIG,
  getDayWorkingWindow,
} from "../utils/helpers/helper-functions.js";
import uploadFileToS3 from "../utils/helpers/uploadSOToS3.js";
import { ALL_ORDERS_CTE, HISTORICAL_JSON } from "../utils/performance-dashboard-helper.js";

const emailDateTimeFormatter = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata",
  day: "2-digit",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hour12: true,
});

const emailDateFormatter = new Intl.DateTimeFormat("en-IN", {
  timeZone: "Asia/Kolkata",
  day: "2-digit",
  month: "short",
  year: "numeric",
});

const formatEmailDate = (value) => (value ? emailDateFormatter.format(new Date(value)) : "-");

const countComplaintWorkingDays = (startDate, endDate) => {
  if (!startDate || !endDate || endDate < startDate) return null;

  const [startYear, startMonth, startDay] = startDate.split("-").map(Number);
  const [endYear, endMonth, endDay] = endDate.split("-").map(Number);

  let cursor = Date.UTC(startYear, startMonth - 1, startDay + 1);
  const end = Date.UTC(endYear, endMonth - 1, endDay);
  let workingDays = 0;

  while (cursor <= end) {
    const current = new Date(cursor);
    const dayToCheck = createISTDate(
      current.getUTCFullYear(),
      current.getUTCMonth(),
      current.getUTCDate(),
      12
    );

    if (getDayWorkingWindow(dayToCheck, WORK_CONFIG)) {
      workingDays += 1;
    }

    cursor += 24 * 60 * 60 * 1000;
  }

  return workingDays;
};

//NEW ADD-ON
const getCurrentKpiWeekDates = () => {
  const istToday = getISTComponents(new Date());

  if (!istToday?.dateString) {
    throw new Error("Could not determine the current date in IST.");
  }

  const monday = new Date(Date.UTC(istToday.year, istToday.month, istToday.day));
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));

  return {
    today: istToday.dateString,
    weekStart: monday.toISOString().slice(0, 10),
  };
};

class O2dService {
  async createSaleOrder(data, userId) {
    const {
      client_name,
      rate,
      ex_works_rate,
      freight,
      quantity_mt,
      rod_size,
      delivery_date,
      bill_to,
      ship_to,
      dispatch_type,
      sales_person_name,
      assigned_to,
      credit_limit_info,
      vehicle_type,
      splitted_from,
      sale_rate,
    } = data;
    const resolvedDispatchType =
      String(rod_size || "")
        .trim()
        .toLowerCase() === "dross"
        ? "Dross"
        : dispatch_type;

    // Check CRM
    const getCrm = await pool.query(
      `SELECT crm
     FROM customers
     WHERE company_name = $1
        OR $1::text = ANY(child_companies)`,
      [client_name]
    );

    if (getCrm.rows[0].crm === null) {
      const error = new Error("Please Assign CRM First");
      error.statusCode = 400;
      error.isOperational = true;
      throw error;
    }

    let orderStatus = null;
    let soGenerationExecutiveId = null;
    let soGenerationExecutiveEmail = null;
    if (credit_limit_info?.credit_limit_approval_request === true) {
      orderStatus = ORDER_STAGES.credit_limit_approval_stage;

      // send notification to sales lead for credit limit approval
      try {
        const salesLeadIdResult = await pool.query(
          `SELECT id, email_id FROM users WHERE role = 'Sales Executive Lead' AND department = 'Sales'`
        );

        const salesLead = salesLeadIdResult.rows[0];
        const salesLeadId = salesLead?.id;

        if (!salesLeadId) {
          throw new Error("Sales Executive Lead not found");
        }

        const notif = await createNotification(
          salesLeadId,
          `Sale Order for ${client_name} requires your approval for credit limit.`,
          "credit_limit_approval_request_notification"
        );
        emitToUser(salesLeadId, "new_notification", notif);

        if (salesLead.email_id) {
          await sendMail({
            to: salesLead.email_id,
            subject: `Credit Limit Approval Required - ${client_name}`,
            templateName: "credit-limit-approval-request",
            replacements: {
              client_name,
              quantity_mt,
              rod_size,
              delivery_date: formatEmailDate(delivery_date),
              dispatch_type: resolvedDispatchType,
              credit_limit: credit_limit_info.credit_limit,
              remaining_credit: credit_limit_info.remaining_credit_limit,
            },
          });
        }
      } catch (error) {
        console.log("error in sending notification to sales lead: ", error);
      }

      // send notification to crm
      // try {
      //   const crmId = getCrm.rows[0].crm;

      //   const notif = await createNotification(
      //     crmId,
      //     `Sale Order for ${client_name} is created and requires credit limit approval from sales lead.`,
      //     "credit_limit_approval_request_notification_to_crm",
      //   );
      //   emitToUser(crmId, "new_notification", notif);
      // } catch (error) {
      //   console.log("error in sending notification to crm: ", error);
      // }
    } else {
      orderStatus = ORDER_STAGES.so_generation_stage;

      // send notification to sale order generator executive
      try {
        const getSoGenerationExecutive = await pool.query(
          `SELECT id, email_id FROM users WHERE role = 'Sale Order Executive' AND department = 'Accounts'`
        );

        const soGenerationExecutive = getSoGenerationExecutive.rows[0];
        // const soGenerationExecutiveId = soGenerationExecutive?.id;
        soGenerationExecutiveId = soGenerationExecutive?.id;
        soGenerationExecutiveEmail = soGenerationExecutive?.email_id;

        if (!soGenerationExecutiveId) {
          throw new Error("Sales Executive not found");
        }

        // const notif = await createNotification(
        //   soGenerationExecutiveId,
        //   `Please create SO for ${client_name}.`,
        //   "so_generation_notification"
        // );
        // emitToUser(soGenerationExecutiveId, "new_notification", notif);
      } catch (error) {
        console.log("error while sending notification: ", error);
      }

      // send notification to crm
      try {
        try {
          const crmId = getCrm.rows[0].crm;

          const notif = await createNotification(
            crmId,
            `Sale Order for ${client_name} is created and sent to sale order generator executive.`,
            "so_generation_notification_to_crm"
          );
          emitToUser(crmId, "new_notification", notif);
        } catch (error) {
          console.log("error in sending notification to crm: ", error);
        }
      } catch (error) {
        console.log("error in sending notification to crm: ", error);
      }
    }

    let originalCreatorId;
    const orderSplitRelatedData = splitted_from ? JSON.stringify({ splitted_from }) : null;
    if (splitted_from) {
      const originalCreatedBy = await pool.query(
        `select created_by from sales_orders where id = $1`,
        [splitted_from]
      );

      if (originalCreatedBy.rows.length === 0) {
        throw new Error("Original order not found");
      }

      originalCreatorId = originalCreatedBy.rows[0].created_by;
    }

    // Insert Sales Order
    const query = `
      INSERT INTO public.sales_orders (
        client_name, rate, ex_works_rate, freight, quantity_mt, rod_size,
        delivery_date, bill_to, ship_to, dispatch_type, sales_person_name,
        assigned_to, created_by, updated_by, credit_limit_info, order_status, vehicle_type, order_split_related, sale_rate
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19
      ) RETURNING *;
    `;

    const values = [
      client_name,
      rate,
      ex_works_rate,
      freight,
      quantity_mt,
      rod_size,
      delivery_date,
      bill_to,
      ship_to,
      resolvedDispatchType,
      sales_person_name,
      originalCreatorId || userId,
      originalCreatorId || userId,
      originalCreatorId || userId,
      credit_limit_info,
      orderStatus,
      vehicle_type,
      orderSplitRelatedData,
      sale_rate,
    ];

    const { rows } = await pool.query(query, values);

    const createdOrder = rows[0];

    if (soGenerationExecutiveId) {
      try {
        const notif = await createNotification(
          soGenerationExecutiveId,
          // `Please create SO for ${createdOrder.client_name}. Order ID: ${createdOrder.id}. Quantity: ${createdOrder.quantity_mt} MT.`,
          `Create SO for ${createdOrder.client_name}. | Order ID: ${createdOrder.id}. | Quantity: ${createdOrder.quantity_mt} MT.`,
          "so_generation_notification"
        );

        emitToUser(soGenerationExecutiveId, "new_notification", notif);
      } catch (error) {
        console.log("Error sending SO creation notification:", error);
      }
    }

    if (soGenerationExecutiveEmail) {
      try {
        await sendMail({
          to: soGenerationExecutiveEmail,
          subject: `Sales Order Request - Order ID: ${createdOrder.id}`,
          templateName: "so-creation-request",
          replacements: {
            order_id: createdOrder.id,
            client_name: createdOrder.client_name,
            quantity_mt: createdOrder.quantity_mt,
            rod_size: createdOrder.rod_size,
            delivery_date: formatEmailDate(createdOrder.delivery_date),
            dispatch_type: createdOrder.dispatch_type,
          },
        });
      } catch (error) {
        console.log("Error sending SO creation email:", error);
      }
    }

    // Send notification to CRM for PO upload
    if (!createdOrder.credit_limit_info?.credit_limit_approval_request) {
      try {
        const crmId = getCrm.rows[0].crm;

        const notif = await createNotification(
          crmId,
          `Please upload the PO for Order ID: ${createdOrder.id}. Client: ${createdOrder.client_name} Quantity: ${createdOrder.quantity_mt} MT`,
          "po_upload_notification_to_crm",
          {
            order_id: createdOrder.id,
            client_name: createdOrder.client_name,
            quantity_mt: createdOrder.quantity_mt,
          }
        );

        emitToUser(crmId, "new_notification", notif);
      } catch (error) {
        console.log("Error sending PO upload notification to CRM:", error);
      }
    }

    return rows[0];
  }

  async getAllClientNamesList(userId) {
    try {
      let query = "";
      let rows = null;

      if (userId === 7 || userId === 6) {
        query = `SELECT ARRAY_AGG(client_name) AS master_client_list
          FROM (
              SELECT company_name AS client_name FROM customers
              UNION
              SELECT UNNEST(child_companies) AS client_name 
              FROM customers 
              WHERE child_companies IS NOT NULL 
          ) AS combined_names;
        `;

        const result = await pool.query(query, []);
        rows = result.rows;
      } else {
        query = `SELECT ARRAY_AGG(client_name) AS master_client_list
          FROM (
              SELECT company_name AS client_name FROM customers where sales_person = $1
              UNION
              SELECT UNNEST(child_companies) AS client_name 
              FROM customers 
              WHERE sales_person = $1 and child_companies IS NOT NULL 
          ) AS combined_names;
        `;

        const result = await pool.query(query, [userId]);
        rows = result.rows;
      }

      return rows[0].master_client_list;

      // Example output: ['AS Metals', 'Alpha Communication LLP', 'Goyal Industries', ...]
    } catch (error) {
      console.error("Error in getting client name list: ", error);
      throw error;
    }
  }

  // async createNewCustomerProfile(customerData) {
  //   const {
  //     customer_type,
  //     company_name,
  //     customer_id, // Note: Handled as a string based on your schema
  //     address,
  //     state,
  //     region,
  //     contact_person,
  //     contact_number,
  //     status,
  //     child_companies, // Expected to be an array of strings
  //   } = customerData;

  //   const query = `
  //     INSERT INTO public.customers (
  //       customer_type, company_name, customer_id, address, state,
  //       region, contact_person, contact_number, status, child_companies
  //     ) VALUES (
  //       $1, $2, $3, $4, $5, $6, $7, $8, $9, $10
  //     ) RETURNING *;
  //   `;

  //   const values = [
  //     customer_type,
  //     company_name,
  //     customer_id,
  //     address,
  //     state,
  //     region,
  //     contact_person,
  //     contact_number,
  //     status,
  //     child_companies,
  //   ];

  //   const { rows } = await pool.query(query, values);
  //   return rows[0];
  // }

  async createNewCustomerProfile(customerData) {
    const {
      customer_type,
      company_name,
      address,
      state,
      region,
      contact_person,
      contact_number,
      status,
      child_companies,
      crm,
      credit_limit,
      sales_person,
      temp_remaining_credit_limit,
    } = customerData;

    const query = `
    INSERT INTO public.customers (
      customer_type,
      company_name,
      address,
      state,
      region,
      contact_person,
      contact_number,
      status,
      create_at,
      updated_at,
      child_companies,
      crm,
      credit_limit,
      sales_person,
      is_deleted,
      temp_remaining_credit_limit
    ) VALUES (
      $1, $2, $3, $4, $5, $6, $7, $8,
      NOW(), NOW(), $9, $10, $11, $12, FALSE, $13
    )
      RETURNING
    *,
    to_json(child_companies) AS child_companies
  `;

    const values = [
      customer_type,
      company_name,
      address,
      state,
      region,
      contact_person,
      contact_number,
      status,
      child_companies,
      crm ?? null,
      Number(credit_limit) || 0,
      sales_person ?? null,
      temp_remaining_credit_limit ?? null,
    ];

    const { rows } = await pool.query(query, values);
    return rows[0];
  }

  // async retrieveAllCustomersList(userId) {
  //   try {
  //     let whereCondition = "WHERE c.sales_person = $1 or c.crm = $1";
  //     let inputArray = [userId];
  //     if (userId === 15 || userId === 9 || userId === 16 || userId === 17) {
  //       whereCondition = "";
  //       inputArray = [];
  //     }

  //     const query = `SELECT
  //           c.*,
  //           COALESCE(pending.total_pending_quantity, 0) AS total_pending_quantity,
  //           CASE
  //               WHEN c.credit_limit = 0 THEN 0
  //               ELSE c.credit_limit - COALESCE(pending.total_pending_quantity, 0)
  //           END AS remaining_credit_limit
  //       FROM
  //           public.customers c
  //       LEFT JOIN LATERAL (
  //           SELECT sum(quantity_mt) AS total_pending_quantity
  //           FROM sales_orders so
  //           WHERE
  //               (so.client_name = c.company_name OR so.client_name = ANY(c.child_companies))
  //               AND (so.payment_status IS NULL OR (so.payment_status->>'payment_status')::boolean = false)
  //       ) pending ON true
  //       ${whereCondition}
  //       ORDER BY
  //           c.id DESC;`;

  //     const { rows } = await pool.query(query, inputArray);

  //     // const crmIds = rows.map((item) => {
  //     //   const {crm} = item;
  //     //   if(crm === null){
  //     //     continue;
  //     //   }
  //     //   return crm;
  //     // });

  //     const userIdsSet = new Set();
  //     for (const item of rows) {
  //       const { crm, sales_person } = item;
  //       if (crm === null || sales_person === null) {
  //         continue;
  //       }
  //       userIdsSet.add(crm);
  //       userIdsSet.add(sales_person);
  //     }

  //     const userIds = [...userIdsSet];

  //     const userDetails = await pool.query(
  //       `select id, username from users where id in (${userIds.join(",")})`
  //     );

  //     return [rows, userDetails?.rows];
  //   } catch (error) {
  //     console.log("error in retrieving customer list: ", error);
  //     throw error;
  //   }
  // }

  async retrieveAllCustomersList(userId) {
    try {
      let whereCondition = "WHERE c.sales_person = $1 or c.crm = $1";
      let inputArray = [userId];

      if (userId === 15 || userId === 9 || userId === 16 || userId === 17) {
        whereCondition = "";
        inputArray = [];
      }

      const isMittaluCompany = (process.env.COMPANY_NAME || "").trim() === "Mittalu Pvt Ltd";

      const query = `
      SELECT
        c.*,
        COALESCE(pending.total_pending_quantity, 0) AS total_pending_quantity,
        CASE
          WHEN c.credit_limit = 0 THEN 0
          ELSE c.credit_limit - COALESCE(pending.total_pending_quantity, 0)
        END AS remaining_credit_limit,
        COALESCE(pending.pending_orders, '[]'::json) AS pending_orders
      FROM public.customers c
      LEFT JOIN LATERAL (
        SELECT
          SUM(so.quantity_mt) AS total_pending_quantity,
          COALESCE(
            json_agg(
              json_build_object(
                'id', so.id,
                'client_name', so.client_name,
                'quantity_mt', so.quantity_mt,
                'expected_delivery_date', so.delivery_date::date,
                'due_date', (
                        SELECT MIN(
                          CASE
                            WHEN ci.complaint_status = 'Closed' AND ci.updated_at IS NOT NULL
                              THEN GREATEST(
                                source_date.base_date + 10,
                                ci.updated_at::date + 10
                              )
                            ELSE source_date.base_date + 10
                          END
                        )
                        FROM overdue_summary_report osr
                        LEFT JOIN complaint_info ci
                          ON ci.sale_order_id = osr.sale_order_id
                        CROSS JOIN LATERAL (
                          SELECT CASE
                            WHEN ${isMittaluCompany ? "TRUE" : "FALSE"}
                              THEN NULLIF(so.receiving_details ->> 'completion_timestamp', '')::date
                            ELSE osr.invoice_date::date
                          END AS base_date
                        ) source_date
                        WHERE osr.sale_order_id = so.id
                          AND osr.is_deleted = false
                          AND osr.is_collected = false
                          AND source_date.base_date IS NOT NULL
                          AND (
                            ci.sale_order_id IS NULL
                            OR ci.complaint_status = 'Closed'
                          )
                      )
              )
              ORDER BY so.delivery_date NULLS LAST, so.id
            ) FILTER (WHERE so.id IS NOT NULL),
            '[]'::json
          ) AS pending_orders
        FROM sales_orders so
        WHERE
          (
            so.client_name = c.company_name
            OR so.client_name = ANY(c.child_companies)
          )
          AND (
            so.payment_status IS NULL
            OR (so.payment_status->>'payment_status')::boolean = false
          )
      ) pending ON true
      ${whereCondition}
      ORDER BY c.id DESC;
    `;

      const { rows } = await pool.query(query, inputArray);

      const userIdsSet = new Set();

      for (const item of rows) {
        const { crm, sales_person } = item;

        if (crm === null || sales_person === null) {
          continue;
        }

        userIdsSet.add(crm);
        userIdsSet.add(sales_person);
      }

      const userIds = [...userIdsSet];

      const userDetails = await pool.query(
        `SELECT id, username FROM users WHERE id IN (${userIds.join(",")})`
      );

      return [rows, userDetails?.rows];
    } catch (error) {
      console.log("error in retrieving customer list: ", error);
      throw error;
    }
  }

  async retrieveCustomerDetailsById(id) {
    const query = "SELECT * FROM public.customers WHERE id = $1";
    const { rows } = await pool.query(query, [id]);
    return rows[0] || null;
  }

  async updateExistingCustomerDetails(id, customerData) {
    const {
      customer_type,
      company_name,
      address,
      state,
      region,
      contact_person,
      contact_number,
      status,
      child_companies,
      credit_limit,
      temp_remaining_credit_limit,
    } = customerData;
    let tempRemainingCreditLimit = null;
    if (Object.hasOwn(customerData, "temp_remaining_credit_limit")) {
      if (temp_remaining_credit_limit == null) {
        throw new BadRequestError("Temporary remaining credit limit is required.");
      }

      const value = Number(temp_remaining_credit_limit);
      if (!Number.isFinite(value)) {
        throw new BadRequestError("Temporary remaining credit limit must be a valid number.");
      }
      tempRemainingCreditLimit = value;
    }

    // Updates based solely on primary key 'id'
    // COALESCE preserves existing DB values if a field isn't passed in the payload
    const query = `
      UPDATE public.customers 
      SET 
        customer_type = COALESCE($1, customer_type),
        company_name = COALESCE($2, company_name),
        address = COALESCE($3, address),
        state = COALESCE($4, state),
        region = COALESCE($5, region),
        contact_person = COALESCE($6, contact_person),
        contact_number = COALESCE($7, contact_number),
        status = COALESCE($8, status),
        child_companies = COALESCE($9, child_companies),
        credit_limit = COALESCE($10, credit_limit),
        temp_remaining_credit_limit = COALESCE($11, temp_remaining_credit_limit),
        updated_at = now()
      WHERE id = $12
      RETURNING *;
    `;

    const values = [
      customer_type ?? null,
      company_name ?? null,
      address ?? null,
      state ?? null,
      region ?? null,
      contact_person ?? null,
      contact_number ?? null,
      status ?? null,
      child_companies ?? null,
      credit_limit !== undefined && credit_limit !== "" && credit_limit !== null
        ? Number(credit_limit)
        : null,
      tempRemainingCreditLimit,
      Number(id), // Primary key
    ];

    const { rows } = await pool.query(query, values);
    return rows[0] || null;
  }

  async getCrmAndSalesPerson(crm, sales_person) {
    try {
      let query = ``;
      if (crm) {
        query = `select id, username, role, department from users where role = 'Customer Relations Handler'`;
      }
      if (sales_person) {
        query = `select id, username, role, department from users where role = 'Sales Executive'`;
      }

      const { rows } = await pool.query(query);

      return rows;
    } catch (error) {
      console.log("error in getting crm and sales person: ", error);
      throw error;
    }
  }

  async updateCrmAndSalesPerson(id, crm, sales) {
    try {
      const updates = [];
      const values = [id];
      let index = 2;

      if (crm !== undefined) {
        updates.push(`crm = $${index++}`);
        values.push(crm);
      }

      if (sales !== undefined) {
        updates.push(`sales_person = $${index++}`);
        values.push(sales);
      }

      if (updates.length === 0) {
        throw new Error("No fields to update");
      }

      const query = `
      UPDATE public.customers
      SET ${updates.join(", ")}
      WHERE id = $1
      RETURNING *;
    `;

      const { rows } = await pool.query(query, values);
      return rows[0] || null;
    } catch (error) {
      console.error("Error updating CRM and sales person:", error);
      throw error;
    }
  }

  async removeCustomerRecordById(id) {
    const query = "DELETE FROM public.customers WHERE id = $1 RETURNING *";
    const { rows } = await pool.query(query, [id]);
    return rows[0] || null;
  }

  async getAllSaleOrder(userId, page = 1, requestedPageSize = 25) {
    const requestedPage = Number(page);
    const safePage = Number.isInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
    const parsedPageSize = Number(requestedPageSize);
    const pageSize =
      Number.isInteger(parsedPageSize) && parsedPageSize >= 10 && parsedPageSize <= 100
        ? parsedPageSize
        : 25;
    const offset = (safePage - 1) * pageSize;
    const query = `
      WITH PendingOrders AS (
          SELECT client_name, COALESCE(SUM(quantity_mt), 0) AS total_pending_quantity
          FROM public.sales_orders
          WHERE payment_status IS NULL
          GROUP BY client_name
      )
      SELECT 
          so.*,
          COALESCE(c.credit_limit, 0) as credit_limit,
          COALESCE(po.total_pending_quantity, 0) as total_pending_quantity,
          (COALESCE(c.credit_limit, 0) - COALESCE(po.total_pending_quantity, 0)) as remaining_credit,
          CASE 
              WHEN COALESCE(c.credit_limit, 0) = 0 THEN 'Advance Payment Required'
              WHEN COALESCE(po.total_pending_quantity, 0) >= COALESCE(c.credit_limit, 0) THEN 'Credit Limit Exceeded'
              ELSE 'Within the Credit Limit'
          END as credit_message
      FROM public.sales_orders so
      LEFT JOIN public.customers c ON so.client_name = c.company_name
      LEFT JOIN PendingOrders po ON so.client_name = po.client_name
      WHERE so.created_by = $1
      ORDER BY so.id DESC
      LIMIT $2 OFFSET $3;
    `;
    const summaryQuery = `
      SELECT
        COUNT(*) AS total_orders,
        COALESCE(SUM(quantity_mt), 0) AS total_quantity_mt,
        COALESCE(
          SUM(COALESCE(rate, 0) * COALESCE(quantity_mt, 0))
            / NULLIF(SUM(quantity_mt), 0),
          0
        ) AS average_rate,
        COUNT(*) FILTER (WHERE COALESCE(dispatch_type, 'Regular') = 'Regular') AS regular_count,
        COUNT(*) FILTER (WHERE dispatch_type = 'Advance') AS advance_count
      FROM public.sales_orders
      WHERE created_by = $1;
    `;

    try {
      const [ordersResult, summaryResult] = await Promise.all([
        pool.query(query, [userId, pageSize, offset]),
        pool.query(summaryQuery, [userId]),
      ]);
      const summary = summaryResult.rows[0] || {};
      const totalItems = Number(summary.total_orders) || 0;

      // Ensure numeric fields are returned as Numbers, not Strings, to the frontend
      return {
        orders: ordersResult.rows.map((row) => ({
          ...row,
          credit_limit: Number(row.credit_limit),
          total_pending_quantity: Number(row.total_pending_quantity),
          remaining_credit: Number(row.remaining_credit),
        })),
        pagination: {
          page: safePage,
          pageSize,
          totalItems,
          totalPages: Math.ceil(totalItems / pageSize),
        },
        summary: {
          totalOrders: totalItems,
          totalQuantityMT: Number(summary.total_quantity_mt) || 0,
          averageRate: Number(summary.average_rate) || 0,
          regularCount: Number(summary.regular_count) || 0,
          advanceCount: Number(summary.advance_count) || 0,
        },
      };
    } catch (error) {
      console.error("Error in getAllSaleOrder: ", error);
      throw error;
    }
  }

  async getSaleOrderById(id) {
    const query = "SELECT * FROM public.sales_orders WHERE id = $1";
    const { rows } = await pool.query(query, [id]);
    return rows[0] || null;
  }

  async updateSaleOrder(id, data, userId) {
    const {
      client_name,
      rate,
      ex_works_rate,
      freight,
      quantity_mt,
      rod_size,
      delivery_date,
      bill_to,
      ship_to,
      dispatch_type,
      sales_person_name,
      assigned_to,
    } = data;

    const query = `
      UPDATE public.sales_orders 
      SET 
        client_name = COALESCE($1, client_name),
        rate = COALESCE($2, rate),
        ex_works_rate = COALESCE($3, ex_works_rate),
        freight = COALESCE($4, freight),
        quantity_mt = COALESCE($5, quantity_mt),
        rod_size = COALESCE($6, rod_size),
        delivery_date = COALESCE($7, delivery_date),
        bill_to = COALESCE($8, bill_to),
        ship_to = COALESCE($9, ship_to),
        dispatch_type = CASE
          WHEN LOWER(BTRIM(COALESCE(COALESCE($6, rod_size), ''))) = 'dross' THEN 'Dross'
          ELSE COALESCE($10, dispatch_type)
        END,
        sales_person_name = COALESCE($11, sales_person_name),
        assigned_to = COALESCE($12, assigned_to),
        updated_by = $13,
        updated_at = now()
      WHERE id = $14
      RETURNING *;
    `;

    const values = [
      client_name,
      rate,
      ex_works_rate,
      freight,
      quantity_mt,
      rod_size,
      delivery_date,
      bill_to,
      ship_to,
      dispatch_type,
      sales_person_name,
      assigned_to,
      userId,
      id,
    ];

    const { rows } = await pool.query(query, values);
    return rows[0] || null;
  }

  async deleteSaleOrder(id) {
    const query = "DELETE FROM public.sales_orders WHERE id = $1 RETURNING *";
    const { rows } = await pool.query(query, [id]);
    return rows[0] || null;
  }

  async checkCreditLimit(body, userId) {
    try {
      const { client_name, quantity_mt } = body;

      if (!client_name || !quantity_mt) {
        throw new Error("Order or Client or Quantity is required");
      }

      const clientCreditLimit = await pool.query(
        `select
          credit_limit,
          COALESCE(temp_remaining_credit_limit, 0) AS temp_remaining_credit_limit
        from customers
        where company_name = $1 or $1::text = any(child_companies)`,
        [client_name]
      );

      if (clientCreditLimit.rows.length === 0) {
        throw new Error("Client Not Found!");
      }

      const response = {};
      response.temp_remaining_credit_limit = Number(
        clientCreditLimit.rows[0].temp_remaining_credit_limit
      );

      if (clientCreditLimit.rows[0].credit_limit === 0) {
        response.credit_limit = 0;
        response.message = "Advance Payment Required";
      } else {
        const creditLimit = clientCreditLimit.rows[0].credit_limit;

        const totalPendingOrder = await pool.query(
          `SELECT sum(quantity_mt) AS total_pending_quantity 
          FROM sales_orders 
          WHERE client_name = $1 
            AND (payment_status is null or (payment_status->>'payment_status')::boolean = false)`,
          [client_name]
        );
        const totalPendingOrderQuantity = totalPendingOrder.rows[0]?.total_pending_quantity || 0;

        if (totalPendingOrderQuantity + quantity_mt >= creditLimit) {
          response.credit_limit = creditLimit;
          response.message = "Credit Limit Exceeded";
          response.remaining_credit =
            parseInt(creditLimit) - (parseInt(totalPendingOrderQuantity || 0) + quantity_mt);
        } else {
          response.credit_limit = creditLimit;
          response.message = "Within the Credit Limit";
          response.remaining_credit =
            parseInt(creditLimit) - (parseInt(totalPendingOrderQuantity || 0) + quantity_mt);
        }
      }
      return response;
    } catch (error) {
      console.log("error in checking credit limit: ", error);
      throw error;
    }
  }

  async getCreditLimitReachedData(
    body,
    userId,
    view,
    page = 1,
    requestedPageSize = 25,
    search = ""
  ) {
    const isProcessedView = view === "processed";
    const requestedPageNumber = Number(page);
    const safePage =
      Number.isInteger(requestedPageNumber) && requestedPageNumber > 0 ? requestedPageNumber : 1;
    const parsedPageSize = Number(requestedPageSize);
    const pageSize =
      Number.isInteger(parsedPageSize) && parsedPageSize >= 10 && parsedPageSize <= 100
        ? parsedPageSize
        : 25;
    const searchPattern = String(search).trim() ? `%${String(search).trim()}%` : null;
    const processedFilter = `credit_limit_info->>'credit_limit_request_approved_at' IS NOT NULL
      OR credit_limit_info->>'credit_limit_request_approval_status' = 'false'`;
    const requestFilters = ["credit_limit_info->>'credit_limit_approval_request' = 'true'"];

    try {
      if (isProcessedView) {
        requestFilters.push(`(${processedFilter})`);
        if (searchPattern) {
          requestFilters.push("(client_name ILIKE $1 OR sales_person_name ILIKE $1)");
        }
      } else if (view === "pending") {
        requestFilters.push(`credit_limit_info->>'credit_limit_request_approved_at' IS NULL`);
        requestFilters.push(
          `credit_limit_info->>'credit_limit_request_approval_status' IS DISTINCT FROM 'false'`
        );
      }

      let totalItems = 0;
      let totalCount = 0;
      let totalPages = 0;
      let effectivePage = 1;
      let offset = 0;

      if (isProcessedView) {
        const searchFilter = searchPattern
          ? "AND (so.client_name ILIKE $1 OR so.sales_person_name ILIKE $1)"
          : "";
        const countResult = await pool.query(
          `
            SELECT
              COUNT(*) FILTER (
                WHERE (${processedFilter})
                  ${searchFilter}
              ) AS total_items,
              COUNT(*) FILTER (WHERE (${processedFilter})) AS total_count
            FROM public.sales_orders so
            WHERE so.credit_limit_info->>'credit_limit_approval_request' = 'true'
          `,
          searchPattern ? [searchPattern] : []
        );
        totalItems = Number(countResult.rows[0]?.total_items || 0);
        totalCount = Number(countResult.rows[0]?.total_count || 0);
        totalPages = Math.ceil(totalItems / pageSize);
        effectivePage = totalPages > 0 ? Math.min(safePage, totalPages) : 1;
        offset = (effectivePage - 1) * pageSize;
      }

      const requestValues = [];
      if (isProcessedView) {
        if (searchPattern) requestValues.push(searchPattern);
      }
      const requestWhere = requestFilters.join(" AND ");
      let pageClause = "";
      if (isProcessedView) {
        requestValues.push(pageSize, offset);
        pageClause = `LIMIT $${requestValues.length - 1} OFFSET $${requestValues.length}`;
      }

      const { rows } = await pool.query(
        `
          WITH RequestedOrders AS (
            SELECT *
            FROM public.sales_orders
            WHERE ${requestWhere}
            ORDER BY id DESC
            ${pageClause}
          ),
          PendingOrders AS (
            SELECT pending.client_name, COALESCE(SUM(pending.quantity_mt), 0) AS total_pending_quantity
            FROM public.sales_orders pending
            JOIN (SELECT DISTINCT client_name FROM RequestedOrders) requested
              ON requested.client_name = pending.client_name
            WHERE pending.payment_status IS NULL
            GROUP BY pending.client_name
          )
          SELECT
            so.*,
            COALESCE(c.credit_limit, 0) AS credit_limit,
            COALESCE(po.total_pending_quantity, 0) AS total_pending_quantity,
            COALESCE(c.credit_limit, 0) - COALESCE(po.total_pending_quantity, 0) AS remaining_credit,
            CASE
              WHEN COALESCE(c.credit_limit, 0) = 0 THEN 'Advance Payment Required'
              WHEN COALESCE(po.total_pending_quantity, 0) >= COALESCE(c.credit_limit, 0)
                THEN 'Credit Limit Exceeded'
              ELSE 'Within the Credit Limit'
            END AS credit_message
          FROM RequestedOrders so
          LEFT JOIN public.customers c ON so.client_name = c.company_name
          LEFT JOIN PendingOrders po ON so.client_name = po.client_name
          ORDER BY so.id DESC
        `,
        requestValues
      );

      const orders = rows.map((row) => ({
        ...row,
        credit_limit: Number(row.credit_limit),
        total_pending_quantity: Number(row.total_pending_quantity),
        remaining_credit: Number(row.remaining_credit),
      }));

      if (!isProcessedView) return orders;
      return {
        orders,
        totalCount,
        pagination: { page: effectivePage, pageSize, totalItems, totalPages },
      };
    } catch (error) {
      console.error("error in getting credit limit reached data: ", error);
      throw error;
    }
  }

  async approveCreditLimitExceededSale(body, userId) {
    try {
      const { order_id, credit_limit_request_approval_status, remark } = body;

      if (!order_id) {
        throw new Error("Order ID is required");
      }

      let soGenerationStage = "";

      const sendNotificationSaleExecutive = async (order_id, order = null) => {
        try {
          const crmIdResult = await pool.query(
            `select c.sales_person from sales_orders so inner join customers c on so.client_name = c.company_name or so.client_name = any(c.child_companies)
          where so.id = $1`,
            [order_id]
          );

          if (crmIdResult.rows.length === 0 || crmIdResult.rows[0].sales_person === null) {
            throw new Error("Please Assign Sales Executive First");
          }
          const salesPersonId = crmIdResult.rows[0].sales_person;

          const notif = await createNotification(
            salesPersonId,
            `Credit Limit Request for Order ID: ${order_id} has been ${credit_limit_request_approval_status ? "approved" : "rejected"} by Sales Lead.`,
            "credit_limit_request_result_notification_to_sales_executive"
          );
          emitToUser(salesPersonId, "new_notification", notif);

          const salesExecutiveUser = await pool.query(`SELECT email_id FROM users WHERE id = $1`, [
            salesPersonId,
          ]);

          const salesExecutiveEmail = salesExecutiveUser.rows[0]?.email_id;
          if (salesExecutiveEmail) {
            await sendMail({
              to: salesExecutiveEmail,
              subject: `Credit Limit Request ${credit_limit_request_approval_status ? "Approved" : "Rejected"} - Order ID: ${order_id}`,
              templateName: "credit-limit-result-mail",
              replacements: {
                order_id,
                client_name: order?.client_name || "-",
                quantity_mt: order?.quantity_mt || "-",
                rod_size: order?.rod_size || "-",
                delivery_date: formatEmailDate(order?.delivery_date),
                dispatch_type: order?.dispatch_type || "-",
                approval_status: credit_limit_request_approval_status ? "Approved" : "Rejected",
              },
            });
          }
        } catch (error) {
          console.log("error while sending notification to sales executive: ", error);
        }
      };

      const sendNotificationToSoExecutive = async (order_id, order) => {
        try {
          try {
            const getSoGenerationExecutive = await pool.query(
              `SELECT id, email_id
               FROM users
               WHERE role = 'Sale Order Executive'
                 AND department = 'Accounts'
               LIMIT 1`
            );

            const soGenerationExecutive = getSoGenerationExecutive.rows[0];
            const soGenerationExecutiveId = soGenerationExecutive?.id;

            if (!soGenerationExecutiveId) {
              throw new Error("Sales Executive not found");
            }

            const notif = await createNotification(
              soGenerationExecutiveId,
              `Please create SO for Order ID: ${order_id}.`,
              "so_generation_notification"
            );
            emitToUser(soGenerationExecutiveId, "new_notification", notif);

            if (soGenerationExecutive.email_id) {
              await sendMail({
                to: soGenerationExecutive.email_id,
                subject: `Sales Order Approved - Order ID: ${order_id}`,
                templateName: "so-creation-request",
                replacements: {
                  order_id,
                  client_name: order.client_name,
                  quantity_mt: order.quantity_mt,
                  rod_size: order.rod_size,
                  delivery_date: formatEmailDate(order.delivery_date),
                  dispatch_type: order.dispatch_type,
                },
              });
            }
          } catch (error) {
            console.log("error while sending notification: ", error);
          }
        } catch (error) {
          console.log("error while sending notification to so executive: ", error);
        }
      };

      if (credit_limit_request_approval_status === true) {
        soGenerationStage = ORDER_STAGES.so_generation_stage;

        const approveQuery = `
        UPDATE sales_orders
        SET credit_limit_info = COALESCE(credit_limit_info, '{}'::jsonb)
            || jsonb_build_object(
              'credit_limit_request_approved_at', now(),
              'credit_limit_request_approval_status', true
            )
            || CASE
                WHEN $3::text IS NOT NULL AND TRIM($3::text) <> ''
                THEN jsonb_build_object('remark', $3::text)
                ELSE '{}'::jsonb
              END,
            order_status = $2
        WHERE id = $1
        RETURNING *;
      `;

        const { rows } = await pool.query(approveQuery, [order_id, soGenerationStage, remark]);

        // sendNotificationToCrm(order_id);
        sendNotificationToSoExecutive(order_id, rows[0]);
        sendNotificationSaleExecutive(order_id, rows[0]);

        const order = rows[0];

        // Send notification to crm after approval for po pdf upload
        const crmIdResult = await pool.query(
          `select c.crm from sales_orders so inner join customers c on so.client_name = c.company_name or so.client_name = any(c.child_companies)
          where so.id = $1`,
          [order_id]
        );

        if (crmIdResult.rows.length === 0 || crmIdResult.rows[0].crm === null) {
          throw new Error("Please Assign CRM First");
        }
        const crmId = crmIdResult.rows[0].crm;
        if (crmId) {
          const notif = await createNotification(
            crmId,
            `Please upload the PO for Order ID: ${order.id}. Client: ${order.client_name}. Qty: ${order.quantity_mt} MT.`,
            "po_upload_notification_to_crm_after_credit_limit_approval"
          );

          emitToUser(crmId, "new_notification", notif);
        }

        return rows[0] || null;
      } else {
        soGenerationStage = ORDER_STAGES.order_completed_stage;

        const rejectQuery = `
        UPDATE sales_orders
        SET credit_limit_info = COALESCE(credit_limit_info, '{}'::jsonb)
            || jsonb_build_object(
              'credit_limit_request_approved_at', now(),
              'credit_limit_request_approval_status', false
            )
            || CASE
                WHEN $3::text IS NOT NULL AND TRIM($3::text) <> ''
                THEN jsonb_build_object('remark', $3::text)
                ELSE '{}'::jsonb
              END,
            order_status = $2
        WHERE id = $1
        RETURNING *;
      `;

        const { rows } = await pool.query(rejectQuery, [order_id, soGenerationStage, remark]);

        // sendNotificationToCrm(order_id);
        sendNotificationSaleExecutive(order_id, rows[0]);

        return rows[0] || null;
      }
    } catch (error) {
      console.log("error in approving credit limit exceeded sale: ", error);
      throw error;
    }
  }

  async generateSaleOrderSlip(body, userId) {
    try {
      // 1. Destructure the order_id and ONLY the allowed fields from the body
      const { order_id, sent_for_so, sent_for_so_at, so_order_completed_at } = body;

      if (!order_id) {
        throw new Error("Order ID is required");
      }

      const customerNameOfSo = await pool.query(
        `select c.crm from sales_orders so inner join customers c on so.client_name = c.company_name OR so.client_name::text = ANY(c.child_companies) where so.id = $1`,
        [order_id]
      );

      if (customerNameOfSo.rows[0].crm === null) {
        throw new Error("Please Assign CRM First");
      }

      // 2. Build a sanitized object to hold only the provided allowed fields
      const sanitizedSlipData = {};

      // Check for undefined so we don't accidentally ignore a valid 'false' boolean
      if (sent_for_so !== undefined) {
        sanitizedSlipData.sent_for_so = Boolean(sent_for_so);
      }

      if (sent_for_so_at) {
        // You can add validation here to ensure it's a valid UTC timestamp if needed,
        // or just trust the frontend string. Example: new Date(sent_for_so_at).toISOString()
        sanitizedSlipData.sent_for_so_at = sent_for_so_at;
      }

      if (so_order_completed_at) {
        sanitizedSlipData.so_order_completed_at = so_order_completed_at;
      }

      // Add PO document dispatch metadata
      sanitizedSlipData.sent_for_po_document = true;
      sanitizedSlipData.sent_for_po_at_timestamp = sent_for_so_at
        ? new Date(sent_for_so_at).toISOString()
        : new Date().toISOString();

      const poRelatedData = {
        sent_for_po_document: true,
        sent_for_po_at_timestamp: sanitizedSlipData.sent_for_po_at_timestamp,
      };

      // If no valid fields were provided, you might want to stop the update to save DB calls
      if (Object.keys(sanitizedSlipData).length === 0) {
        throw new Error("No valid sale order generation fields provided to update");
      }

      const getSaleOrdersExecutiveId = await pool.query(
        `select id from users where role = 'Sale Order Executive' and department = 'Accounts'`
      );
      const salesOrdersExecutiveId = getSaleOrdersExecutiveId.rows[0].id;

      if (!salesOrdersExecutiveId) {
        throw new Error("Sales Order Executive not found");
      }

      // 3. Merge the sanitized JSON object with the existing one
      const query = `
        UPDATE public.sales_orders
        SET 
          sale_order_generation = COALESCE(sale_order_generation, '{}'::jsonb) || $1::jsonb,
          po_related = COALESCE(po_related, '{}'::jsonb) || $5::jsonb,
          updated_at = now(),
          updated_by = $2,
          assigned_to = $4
        WHERE id = $3
        RETURNING *;
      `;

      // Stringify the cleanly built object
      const values = [
        JSON.stringify(sanitizedSlipData),
        userId,
        order_id,
        salesOrdersExecutiveId,
        JSON.stringify(poRelatedData),
      ];

      const { rows } = await pool.query(query, values);
      return rows[0] || null;
    } catch (error) {
      console.error("Error in generating sale order slip: ", error);
      throw error;
    }
  }

  async updatePoRelated(id, po_data, userId) {
    try {
      if (!id) {
        throw new Error("Order ID is required");
      }

      const query = `
        UPDATE public.sales_orders
        SET po_related = COALESCE(po_related, '{}'::jsonb) || jsonb_build_object(
              'sent_for_po_document', COALESCE(po_related->'sent_for_po_document', 'true'::jsonb),
              'sent_for_po_at_timestamp', COALESCE(po_related->'sent_for_po_at_timestamp', COALESCE(sale_order_generation->'sent_for_so_at', to_jsonb(now()::text)))
            ) || $2::jsonb,
            updated_at = now(),
            updated_by = $3
        WHERE id = $1
        RETURNING *;
      `;
      const { rows } = await pool.query(query, [id, JSON.stringify(po_data), userId]);
      return rows[0] || null;
    } catch (error) {
      console.error("Error in updatePoRelated: ", error);
      throw error;
    }
  }

  // 1. Get sales order by ID
  async getSalesOrderById(orderId) {
    try {
      const query = `
      SELECT
        id,
        client_name,
        rate,
        ex_works_rate,
        freight,
        quantity_mt,
        delivery_date,
        bill_to,
        ship_to,
        dispatch_type
      FROM public.sales_orders
      WHERE id = $1;
    `;
      const { rows } = await pool.query(query, [orderId]);
      return rows[0] || null;
    } catch (error) {
      console.error("Error in fetching sales order by ID:", error);
      throw error;
    }
  }

  // 2. Update editable fields
  async updateSalesOrderDetails(orderId, updateData, userId) {
    try {
      const query = `
      UPDATE public.sales_orders
      SET
        rate = $1,
        ex_works_rate = $2,
        freight = $3,
        quantity_mt = $4,
        delivery_date = $5,
        bill_to = $6,
        ship_to = $7,
        dispatch_type = $8,
        updated_at = NOW(),
        updated_by = $9
      WHERE id = $10
      RETURNING *;
    `;

      const values = [
        updateData.rate,
        updateData.ex_works_rate,
        updateData.freight,
        updateData.quantity_mt,
        updateData.delivery_date,
        updateData.bill_to,
        updateData.ship_to,
        updateData.dispatch_type,
        userId,
        orderId,
      ];

      const { rows } = await pool.query(query, values);

      if (rows.length === 0) {
        throw new Error("Sales order not found");
      }

      return rows[0];
    } catch (error) {
      console.error("Error in updating sales order details:", error);
      throw error;
    }
  }

  // 1. Create update request records with transaction
  async createSalesOrderUpdateRequests(orderId, changes, userId) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // Verify that the sales order exists
      const checkOrder = await client.query("SELECT id FROM public.sales_orders WHERE id = $1", [
        orderId,
      ]);
      if (checkOrder.rows.length === 0) {
        throw new Error("Sales order not found");
      }

      const insertedRecords = [];

      // Insert each changed field as an individual row
      for (const item of changes) {
        const query = `
          INSERT INTO public.update_request_records
            (order_id, updated_by, old_value, new_value, status, created_at)
          VALUES
            ($1, $2, $3::jsonb, $4::jsonb, 'Pending', CURRENT_TIMESTAMP)
          RETURNING *;
        `;

        const values = [
          orderId,
          userId,
          JSON.stringify(item.old_value),
          JSON.stringify(item.new_value),
        ];

        const { rows } = await client.query(query, values);

        const fieldLabels = {
          client_name: "Client Name",
          rate: "Rate",
          ex_works_rate: "Ex Works Rate",
          freight: "Freight",
          quantity_mt: "Quantity MT",
          delivery_date: "Delivery Date",
          dispatch_type: "Dispatch Type",
          bill_to: "Bill To",
          ship_to: "Ship To",
        };

        const fieldKey = Object.keys(item.old_value)[0];

        const fieldLabel = fieldLabels[fieldKey] || fieldKey;

        const oldValue = item.old_value[fieldKey];
        const newValue = item.new_value[fieldKey];

        const message = `Update Request - Order #${orderId}: ${fieldLabel} change from ${oldValue} to ${newValue}.`;
        const message_id = `update_request_notification_to_sales_team_lead`;
        sendNotificationToSalesTeamLead(orderId, message, message_id);
        sendNotificationToAccountsTeam(orderId, message, message_id);

        if (rows[0]) {
          insertedRecords.push(rows[0]);
        }
      }

      await client.query("COMMIT");
      return insertedRecords;
    } catch (error) {
      await client.query("ROLLBACK");
      console.error("Error in creating sales order update requests:", error);
      throw error;
    } finally {
      client.release();
    }
  }

  // 2. Get all update request records & history for an order
  async getSalesOrderUpdateHistory(orderId) {
    try {
      const query = `
        SELECT 
          ur.id,
          ur.order_id,
          ur.updated_by,
          u.username AS updated_by_name,
          ur.old_value,
          ur.new_value,
          ur.status,
          ur.created_at,
          ur.status_updated_at
        FROM public.update_request_records ur
        LEFT JOIN public.users u ON ur.updated_by = u.id
        WHERE ur.order_id = $1
        ORDER BY ur.created_at DESC, ur.id DESC;
      `;

      const { rows } = await pool.query(query, [orderId]);
      return rows;
    } catch (error) {
      console.error("Error in fetching sales order update history:", error);
      throw error;
    }
  }

  async getAssignedDeliveryAndWeightByCRM(
    userId,
    page = 1,
    requestedPageSize = 25,
    search = "",
    deliveryStatus = "All",
    settlement = "All",
    isAdmin = false
  ) {
    try {
      const requestedPage = Number(page);
      const safePage = Number.isInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
      const parsedPageSize = Number(requestedPageSize);
      const pageSize =
        Number.isInteger(parsedPageSize) && parsedPageSize >= 10 && parsedPageSize <= 100
          ? parsedPageSize
          : 25;
      const offset = (safePage - 1) * pageSize;
      const filterValues = [];
      const conditions = [
        "so.sale_order_generation->>'sent_for_so' = 'true'",
        "so.intimation_thankyou->>'completed_at' IS NOT NULL",
        "so.invoice_and_dispatch->>'invoice_completed_at' IS NOT NULL",
      ];

      if (!isAdmin) {
        filterValues.push(userId);
        conditions.push(`EXISTS (
          SELECT 1
          FROM public.customers c
          WHERE c.crm = $1
            AND (
              so.client_name = c.company_name
              OR so.client_name = ANY(c.child_companies)
            )
        )`);
      }

      const searchTerm = String(search || "").trim();
      if (searchTerm) {
        filterValues.push(`%${searchTerm}%`);
        const searchParameter = `$${filterValues.length}`;
        conditions.push(`(
            so.client_name ILIKE ${searchParameter}
            OR so.id::text ILIKE ${searchParameter}
            OR so.sale_order_generation->'sale_order_details'->>'orderno' ILIKE ${searchParameter}
            OR so.invoice_and_dispatch::text ILIKE ${searchParameter}
          )`);
      }

      if (deliveryStatus && deliveryStatus.toLowerCase() !== "all") {
        filterValues.push(deliveryStatus);
        conditions.push(
          `LOWER(COALESCE(NULLIF(so.delivery_and_weight->>'delivery_status', ''), 'Not Delivered')) = LOWER($${filterValues.length})`
        );
      }

      if (settlement && settlement.toLowerCase() !== "all") {
        filterValues.push(settlement);
        conditions.push(
          `LOWER(COALESCE(NULLIF(so.delivery_and_weight->>'settlement', ''), 'Settled')) = LOWER($${filterValues.length})`
        );
      }

      const whereClause = conditions.join("\n          AND ");
      const query = `
        SELECT so.*, so.delivery_date::text AS delivery_date
        FROM public.sales_orders so
        WHERE ${whereClause}
        ORDER BY so.id DESC
        LIMIT $${filterValues.length + 1} OFFSET $${filterValues.length + 2}
      `;
      const { rows } = await pool.query(query, [...filterValues, pageSize + 1, offset]);
      const hasNext = rows.length > pageSize;
      const orders = hasNext ? rows.slice(0, pageSize) : rows;

      return {
        orders,
        pagination: {
          page: safePage,
          pageSize,
          hasNext,
        },
      };
    } catch (error) {
      console.error("Error in getAssignedDeliveryAndWeightByCRM: ", error);
      throw error;
    }
  }

  async createPartialSalesOrder(previousOrderId, partialQuantity) {
    try {
      // 1. Verify that the parent order exists and has sufficient quantity
      const parentCheckQuery = `
      SELECT id, quantity_mt 
      FROM public.sales_orders 
      WHERE id = $1
    `;
      const parentCheck = await pool.query(parentCheckQuery, [previousOrderId]);

      if (!parentCheck.rows.length) {
        return {
          error: "NOT_FOUND",
          message: "Previous sales order not found",
        };
      }

      const currentParentQty = parseFloat(parentCheck.rows[0].quantity_mt) || 0;

      // Partial quantity cannot be greater than or equal to total parent order quantity
      if (partialQuantity >= currentParentQty) {
        return {
          error: "INVALID_QUANTITY",
          message: `Partial quantity (${partialQuantity} MT) must be less than current order quantity (${currentParentQty} MT).`,
        };
      }

      // 2. Insert new child order and subtract quantity from parent order
      const query = `
      WITH new_partial_order AS (
        -- Create the new partial sales order with the partial quantity ($2)
        INSERT INTO public.sales_orders (
          client_name,
          rate,
          ex_works_rate,
          freight,
          quantity_mt,
          rod_size,
          delivery_date,
          bill_to,
          ship_to,
          dispatch_type,
          sales_person_name,
          assigned_to,
          created_by,
          updated_by,
          sale_order_generation,
          credit_limit_info,
          dispatch_info,
          order_status
        )
        SELECT
          client_name,
          rate,
          ex_works_rate,
          freight,
          $2::numeric,
          rod_size,
          delivery_date,
          bill_to,
          ship_to,
          dispatch_type,
          sales_person_name,
          assigned_to,
          created_by,
          updated_by,
          sale_order_generation,
          credit_limit_info,
          jsonb_build_object(
            'partial_dispatch', true,
            'partial_dispatch_from', id::text
          ),
          'So Generation Completed'
        FROM public.sales_orders
        WHERE id = $1
        RETURNING *
      ),
      update_parent_order AS (
        -- Subtract the partial quantity ($2) from parent and append to partial_dispatches history
        UPDATE public.sales_orders
        SET
          quantity_mt = ROUND((quantity_mt::numeric - $2::numeric), 3),
          dispatch_info = jsonb_set(
            COALESCE(dispatch_info, '{}'::jsonb),
            '{partial_dispatches}',
            COALESCE(dispatch_info->'partial_dispatches', '[]'::jsonb) || jsonb_build_array(
              jsonb_build_object(
                'child_order_id', (SELECT id FROM new_partial_order),
                'quantity_mt', $2::numeric,
                'created_at', TO_CHAR(NOW() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
              )
            ),
            true
          ),
          updated_at = NOW()
        WHERE id = $1
        RETURNING id, quantity_mt
      )
      SELECT * FROM new_partial_order;
    `;

      const { rows } = await pool.query(query, [previousOrderId, partialQuantity]);

      return rows[0] || null;
    } catch (error) {
      console.error("Error creating partial sales order:", error);
      throw error;
    }
  }

  async getQualityUncheckedData(
    userId,
    page = 1,
    requestedPageSize = 25,
    isAdmin = false,
    search = ""
  ) {
    try {
      const requestedPage = Number(page);

      const safePage = Number.isInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;

      const parsedPageSize = Number(requestedPageSize);

      const pageSize =
        Number.isInteger(parsedPageSize) && parsedPageSize >= 10 && parsedPageSize <= 100
          ? parsedPageSize
          : 25;

      const offset = (safePage - 1) * pageSize;

      const conditions = [
        "so.delivery_and_weight->>'delivery_status' = 'Delivered'",
        `(
          so.delivery_and_weight->>'quality_confirmation_status' IS NULL
          OR so.delivery_and_weight->>'quality_confirmation_status'
             NOT IN ('Yes', 'No within TAT', 'NO without TAT')
        )`,
      ];
      const filterValues = [];

      if (!isAdmin) {
        filterValues.push(userId);
        conditions.push(`EXISTS (
          SELECT 1
          FROM public.customers c
          WHERE c.crm = $1
            AND (
              so.client_name = c.company_name
              OR so.client_name = ANY(c.child_companies)
            )
        )`);
      }

      const searchTerm = String(search || "").trim();
      if (searchTerm) {
        filterValues.push(`%${searchTerm}%`);
        const searchParameter = `$${filterValues.length}`;
        conditions.push(`(
          so.client_name ILIKE ${searchParameter}
          OR so.id::text ILIKE ${searchParameter}
          OR EXISTS (
            SELECT 1
            FROM jsonb_array_elements(
              CASE
                WHEN jsonb_typeof(so.invoice_and_dispatch->'invoices') = 'array'
                  THEN so.invoice_and_dispatch->'invoices'
                ELSE '[]'::jsonb
              END
            ) AS invoice
            WHERE COALESCE(invoice->>'invoice', '') ILIKE ${searchParameter}
          )
        )`);
      }

      const whereClause = `WHERE ${conditions.join("\n        AND ")}`;

      const countQuery = `
      SELECT COUNT(*) AS total_items
      FROM public.sales_orders so
      ${whereClause}
    `;

      const ordersQuery = `
      SELECT so.*
      FROM public.sales_orders so
      ${whereClause}
      ORDER BY so.id ASC
      LIMIT $${filterValues.length + 1} OFFSET $${filterValues.length + 2}
    `;

      const [countResult, ordersResult] = await Promise.all([
        pool.query(countQuery, filterValues),
        pool.query(ordersQuery, [...filterValues, pageSize, offset]),
      ]);

      const totalItems = Number(countResult.rows[0]?.total_items || 0);

      return {
        orders: ordersResult.rows,
        pagination: {
          page: safePage,
          pageSize,
          totalItems,
          totalPages: Math.ceil(totalItems / pageSize),
        },
      };
    } catch (error) {
      console.log("Error in getting quality unchecked data:", error);
      throw error;
    }
  }

  // 1. Get all update request records across all orders
  async getAllOrderUpdateRequests(view, page = 1, requestedPageSize = 25, search = "") {
    try {
      const query = `
        SELECT 
          ur.id,
          ur.order_id,
          ur.updated_by,
          u.username AS requested_by_name,
          ur.old_value,
          ur.new_value,
          ur.status,
          ur.created_at,
          ur.status_updated_at,
          so.client_name,
          so.sales_person_name
        FROM public.update_request_records ur
        JOIN public.sales_orders so ON ur.order_id = so.id
        LEFT JOIN public.users u ON ur.updated_by = u.id
      `;

      if (view === "pending") {
        const [recordsResult, countsResult] = await Promise.all([
          pool.query(
            `${query} WHERE ur.status = 'Pending' ORDER BY ur.created_at DESC, ur.id DESC`
          ),
          pool.query(`
            SELECT
              COUNT(*) FILTER (WHERE status = 'Pending') AS pending_count,
              COUNT(*) FILTER (WHERE status IS DISTINCT FROM 'Pending') AS history_count
            FROM public.update_request_records
          `),
        ]);
        return {
          records: recordsResult.rows,
          counts: {
            pending: Number(countsResult.rows[0]?.pending_count || 0),
            history: Number(countsResult.rows[0]?.history_count || 0),
          },
        };
      }

      if (view !== "history") {
        const { rows } = await pool.query(`${query} ORDER BY ur.created_at DESC, ur.id DESC`);
        return rows;
      }

      const requestedPage = Number(page);
      const safePage = Number.isInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
      const parsedPageSize = Number(requestedPageSize);
      const pageSize =
        Number.isInteger(parsedPageSize) && parsedPageSize >= 10 && parsedPageSize <= 100
          ? parsedPageSize
          : 25;
      const values = [];
      let searchPredicate = "";
      const searchTerm = String(search).trim();

      if (searchTerm) {
        values.push(`%${searchTerm}%`);
        const parameter = `$${values.length}`;
        searchPredicate = `AND (
          ur.order_id::text ILIKE ${parameter}
          OR so.client_name ILIKE ${parameter}
          OR so.sales_person_name ILIKE ${parameter}
          OR u.username ILIKE ${parameter}
          OR ur.new_value::text ILIKE ${parameter}
        )`;
      }

      const whereClause = `ur.status IS DISTINCT FROM 'Pending' ${searchPredicate}`;
      const countResult = searchTerm
        ? await pool.query(
            `
              SELECT COUNT(*) AS total_items
              FROM public.update_request_records ur
              JOIN public.sales_orders so ON ur.order_id = so.id
              LEFT JOIN public.users u ON ur.updated_by = u.id
              WHERE ${whereClause}
            `,
            values
          )
        : await pool.query(`
            SELECT COUNT(*) AS total_items
            FROM public.update_request_records
            WHERE status IS DISTINCT FROM 'Pending'
          `);
      const totalItems = Number(countResult.rows[0]?.total_items || 0);
      const totalPages = Math.ceil(totalItems / pageSize);
      const effectivePage = totalPages > 0 ? Math.min(safePage, totalPages) : 1;
      const offset = (effectivePage - 1) * pageSize;
      const { rows } = await pool.query(
        `${query}
        WHERE ${whereClause}
        ORDER BY ur.created_at DESC, ur.id DESC
        LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
        [...values, pageSize, offset]
      );

      return {
        records: rows,
        pagination: { page: effectivePage, pageSize, totalItems, totalPages },
      };
    } catch (error) {
      console.error("Error fetching all order update requests:", error);
      throw error;
    }
  }

  // 2. Review (Approve / Reject) an update request with safe SQL type casting
  async reviewOrderUpdateRequest(recordId, action, reviewerId) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      // Fetch and lock the pending record
      const { rows } = await client.query(
        `SELECT * FROM public.update_request_records WHERE id = $1 FOR UPDATE`,
        [recordId]
      );

      const record = rows[0];
      if (!record || record.status !== "Pending") {
        throw new Error("Update request not found or already reviewed");
      }

      if (action === "Approved") {
        // Extract the field key and typed value from new_value JSONB
        const fieldKey = Object.keys(record.new_value)[0];
        const fieldValue = record.new_value[fieldKey];

        const oldValue = record.old_value?.[fieldKey] ?? "N/A";
        const newValue = record.new_value?.[fieldKey] ?? "N/A";

        // Whitelist allowed fields to prevent any arbitrary column injection
        const allowedFields = {
          client_name: "text",
          rate: "numeric(12,2)",
          ex_works_rate: "numeric(12,2)",
          freight: "numeric(12,2)",
          quantity_mt: "numeric(12,3)",
          delivery_date: "date",
          dispatch_type: "character varying(100)",
          bill_to: "text",
          ship_to: "text",
        };

        const targetType = allowedFields[fieldKey];
        if (!targetType) {
          throw new Error(`Field '${fieldKey}' is not an allowed editable field.`);
        }

        // Dynamically update the specific column in public.sales_orders
        const updateSalesOrderSql = `
          UPDATE public.sales_orders
          SET ${fieldKey} = $1::${targetType},
              updated_at = NOW(),
              updated_by = $2
          WHERE id = $3
        `;

        const fieldLabels = {
          client_name: "Client Name",
          rate: "Rate",
          ex_works_rate: "Ex Works Rate",
          freight: "Freight",
          quantity_mt: "Quantity MT",
          delivery_date: "Delivery Date",
          dispatch_type: "Dispatch Type",
          bill_to: "Bill To",
          ship_to: "Ship To",
        };

        await client.query(updateSalesOrderSql, [fieldValue, reviewerId, record.order_id]);

        const fieldLabel = fieldLabels[fieldKey];

        sendNotificationToCrm(
          record.order_id,
          `Order Id: ${record.order_id} has been updated: ${fieldLabel} changed from ${oldValue} to ${newValue}.`,
          "sale_order_edit_notification"
        );
      }

      // Update the record status in public.update_request_records
      const updateRecordSql = `
        UPDATE public.update_request_records
        SET status = $1,
            status_updated_at = NOW()
        WHERE id = $2
        RETURNING *;
      `;

      const updatedRecord = await client.query(updateRecordSql, [action, recordId]);

      await client.query("COMMIT");
      return updatedRecord.rows[0];
    } catch (error) {
      await client.query("ROLLBACK");
      console.error("Error reviewing order update request:", error);
      throw error;
    } finally {
      client.release();
    }
  }

  async getSOGenerationRequestData(userId) {
    try {
      const query = `
        SELECT * FROM public.sales_orders
        WHERE sale_order_generation->>'sent_for_so' = 'true' and sale_order_generation->>'so_order_completed_at' is null
        ORDER BY id DESC
        `;
      const { rows } = await pool.query(query, []);
      return rows;
    } catch (error) {
      console.log("error in getting so generation request data: ", error);
      throw error;
    }
  }

  async completeSOGenerationRequest(id, userId, document_url) {
    try {
      const crmQuery = `
      SELECT c.crm 
      FROM sales_orders so 
      INNER JOIN customers c ON so.client_name = c.company_name OR so.client_name::text = ANY(c.child_companies)
      WHERE so.id = $1
    `;
      const crmResult = await pool.query(crmQuery, [id]);

      if (crmResult.rows.length === 0) {
        throw new Error("Please Assign CRM First");
      }

      // Extract the crmId (defaulting to null if the record isn't found)
      const crmId = crmResult.rows[0].crm;

      const soGenerationComplete = ORDER_STAGES.so_generation_completed_stage;

      const query = `
        UPDATE public.sales_orders
        SET sale_order_generation = COALESCE(sale_order_generation, '{}'::jsonb) || jsonb_build_object(
            'so_order_completed_at', now(),
            'document_url', $3::text
        ),
        order_status = $5,
        assigned_to = $4,
        updated_at = now(),
        updated_by = $2
        WHERE id = $1
        RETURNING *;
      `;

      try {
        const notif = await createNotification(
          crmId,
          `Sale Order for Order ID: ${id} is created from Accounts Team!`,
          "so_generation_completion_notification"
        );
        emitToUser(crmId, "new_notification", notif);
      } catch (error) {
        console.log("error while sending notification: ", error);
      }

      const { rows } = await pool.query(query, [
        id,
        userId,
        document_url,
        crmId,
        soGenerationComplete,
      ]);
      return rows[0];
    } catch (error) {
      console.log("error in completing so generation request: ", error);
      throw error;
    }
  }

  async getCompletedSOGenerationRequestData(userId, page = 1, requestedPageSize = 25, search = "") {
    try {
      const requestedPage = Number(page);
      const safePage = Number.isInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
      const parsedPageSize = Number(requestedPageSize);
      const pageSize =
        Number.isInteger(parsedPageSize) && parsedPageSize >= 10 && parsedPageSize <= 100
          ? parsedPageSize
          : 25;
      const offset = (safePage - 1) * pageSize;
      const searchTerm = String(search).trim();
      const searchPattern = `%${searchTerm}%`;
      const searchClause = searchTerm
        ? ` AND (client_name ILIKE $1 OR sales_person_name ILIKE $1 OR id::text ILIKE $1)`
        : "";
      const filterValues = searchTerm ? [searchPattern] : [];
      const limitParameter = filterValues.length + 1;
      const query = `
        SELECT * FROM public.sales_orders
        WHERE sale_order_generation->>'sent_for_so' = 'true'
          AND sale_order_generation->>'so_order_completed_at' IS NOT NULL
          ${searchClause}
        ORDER BY id DESC
        LIMIT $${limitParameter} OFFSET $${limitParameter + 1}
      `;
      const countQuery = `
        SELECT COUNT(*) AS total_items
        FROM public.sales_orders
        WHERE sale_order_generation->>'sent_for_so' = 'true'
          AND sale_order_generation->>'so_order_completed_at' IS NOT NULL
          ${searchClause}
      `;
      const [countResult, ordersResult] = await Promise.all([
        pool.query(countQuery, filterValues),
        pool.query(query, [...filterValues, pageSize, offset]),
      ]);
      const totalItems = Number(countResult.rows[0]?.total_items || 0);
      return {
        orders: ordersResult.rows,
        pagination: {
          page: safePage,
          pageSize,
          totalItems,
          totalPages: Math.ceil(totalItems / pageSize),
        },
      };
    } catch (error) {
      console.log("error in getting so generation request data: ", error);
      throw error;
    }
  }

  async getAssignedSOByCRM(
    userId,
    page = 1,
    requestedPageSize = 25,
    deliveryStartDate,
    deliveryEndDate,
    orderStatus,
    dispatchType,
    delayReason,
    search = "",
    receivingProofPending = false
  ) {
    try {
      const requestedPage = Number(page);
      const safePage = Number.isInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
      const parsedPageSize = Number(requestedPageSize);
      const pageSize =
        Number.isInteger(parsedPageSize) && parsedPageSize >= 10 && parsedPageSize <= 100
          ? parsedPageSize
          : 25;
      const offset = (safePage - 1) * pageSize;
      const getFilterValues = (value) =>
        (Array.isArray(value) ? value : value ? [value] : [])
          .filter((item) => typeof item === "string")
          .map((item) => item.trim())
          .filter((item) => item && item !== "all");
      const orderStatuses = getFilterValues(orderStatus);
      const dispatchTypes = getFilterValues(dispatchType);
      const delayReasons = getFilterValues(delayReason);
      const baseWhereClause = `
        WHERE so.sale_order_generation->>'sent_for_so' = 'true'
          AND EXISTS (
            SELECT 1
            FROM public.customers c
            WHERE c.crm = $1
              AND (
                so.client_name = c.company_name
                OR so.client_name = ANY(c.child_companies)
              )
          )
      `;
      const filterValues = [userId];
      let filteredWhereClause = baseWhereClause;

      if (receivingProofPending) {
        filteredWhereClause += `
          AND NULLIF(TRIM(so.invoice_and_dispatch->>'invoice_completed_at'), '') IS NOT NULL
          AND NULLIF(TRIM(so.receiving_details->>'completion_timestamp'), '') IS NULL
        `;
      }

      if (deliveryStartDate) {
        filterValues.push(deliveryStartDate);
        filteredWhereClause += ` AND so.delivery_date::date >= $${filterValues.length}::date`;
      }
      if (deliveryEndDate) {
        filterValues.push(deliveryEndDate);
        filteredWhereClause += ` AND so.delivery_date::date <= $${filterValues.length}::date`;
      }
      if (orderStatuses.length > 0) {
        filterValues.push(orderStatuses);
        filteredWhereClause += ` AND so.order_status = ANY($${filterValues.length}::text[])`;
      }
      if (dispatchTypes.length > 0) {
        filterValues.push(dispatchTypes);
        filteredWhereClause += ` AND so.dispatch_info->>'dispatch_type' = ANY($${filterValues.length}::text[])`;
      }
      if (delayReasons.length > 0) {
        filterValues.push(delayReasons);
        filteredWhereClause += ` AND so.dispatch_info->>'delay_reason' = ANY($${filterValues.length}::text[])`;
      }
      const searchTerm = String(search || "").trim();
      if (searchTerm) {
        filterValues.push(`%${searchTerm}%`);
        const searchParameter = `$${filterValues.length}`;
        filteredWhereClause += ` AND (
          so.client_name ILIKE ${searchParameter}
          OR so.sales_person_name ILIKE ${searchParameter}
          OR so.id::text ILIKE ${searchParameter}
          OR so.sale_order_generation->'sale_order_details'->>'orderno' ILIKE ${searchParameter}
        )`;
      }

      const summaryQuery = `
        SELECT
          COUNT(*) AS total_items,
          COALESCE(SUM(so.quantity_mt), 0) AS total_volume_mt
        FROM public.sales_orders so
        ${baseWhereClause}
      `;
      const countQuery = `
        SELECT COUNT(*) AS total_items
        FROM public.sales_orders so
        ${filteredWhereClause}
      `;
      const limitParameter = filterValues.length + 1;
      const offsetParameter = filterValues.length + 2;
      const ordersQuery = `
        SELECT so.*, so.delivery_date::text AS delivery_date
        FROM public.sales_orders so
        ${filteredWhereClause}
        ORDER BY so.created_at DESC NULLS LAST, so.id DESC
        LIMIT $${limitParameter} OFFSET $${offsetParameter}
      `;
      // console.log("[getAssignedSOByCRM] Executing pagination queries", {
      //   summaryQuery,
      //   summaryParams: [userId],
      //   countQuery,
      //   countParams: filterValues,
      //   ordersQuery,
      //   ordersParams: [...filterValues, pageSize, offset],
      // });
      const [summaryResult, countResult, ordersResult] = await Promise.all([
        pool.query(summaryQuery, [userId]),
        pool.query(countQuery, filterValues),
        pool.query(ordersQuery, [...filterValues, pageSize, offset]),
      ]);
      const totalItems = Number(countResult.rows[0]?.total_items || 0);
      const allTotalItems = Number(summaryResult.rows[0]?.total_items || 0);
      const totalVolumeMT = Number(summaryResult.rows[0]?.total_volume_mt || 0);

      return {
        orders: ordersResult.rows,
        pagination: {
          page: safePage,
          pageSize,
          totalItems,
          allTotalItems,
          totalVolumeMT,
          totalPages: Math.ceil(totalItems / pageSize),
        },
      };
    } catch (error) {
      console.log("error in getting so generation request data: ", error);
      throw error;
    }
  }

  async updateDispatchInformation(
    id,
    dispatch_type,
    dispatch_status,
    userId,
    dispatch_at,
    delay_reason,
    userName = null
  ) {
    try {
      const query = `
      UPDATE public.sales_orders
      SET dispatch_info = (
        -- Step 1: Ensure history array exists, preserving past state if history was empty
        jsonb_set(
          COALESCE(dispatch_info, '{}'::jsonb),
          '{history}',
          CASE 
            -- Case 1: History already exists -> append new entry
            WHEN (dispatch_info->'history') IS NOT NULL AND jsonb_typeof(dispatch_info->'history') = 'array' THEN
              (dispatch_info->'history') || jsonb_build_array(
                jsonb_build_object(
                  'dispatch_type', $3::text,
                  'delay_reason', $6::text,
                  'dispatch_status', $2::boolean,
                  'dispatch_at', $5::timestamp,
                  'updated_by', $4::integer,
                  'updated_by_name', $7::text,
                  'updated_at', now()
                )
              )
            -- Case 2: History doesn't exist, but an old dispatch_type existed -> archive old + append new
            WHEN dispatch_info->>'dispatch_type' IS NOT NULL THEN
              jsonb_build_array(
                jsonb_build_object(
                  'dispatch_type', dispatch_info->>'dispatch_type',
                  'delay_reason', dispatch_info->>'delay_reason',
                  'dispatch_status', (dispatch_info->>'dispatch_status')::boolean,
                  'dispatch_at', dispatch_info->>'dispatch_at',
                  'updated_by', updated_by,
                  'updated_at', updated_at
                ),
                jsonb_build_object(
                  'dispatch_type', $3::text,
                  'delay_reason', $6::text,
                  'dispatch_status', $2::boolean,
                  'dispatch_at', $5::timestamp,
                  'updated_by', $4::integer,
                  'updated_by_name', $7::text,
                  'updated_at', now()
                )
              )
            -- Case 3: Brand new record -> initialize array with first entry
            ELSE
              jsonb_build_array(
                jsonb_build_object(
                  'dispatch_type', $3::text,
                  'delay_reason', $6::text,
                  'dispatch_status', $2::boolean,
                  'dispatch_at', $5::timestamp,
                  'updated_by', $4::integer,
                  'updated_by_name', $7::text,
                  'updated_at', now()
                )
              )
          END
        )
        -- Step 2: Overwrite top-level keys with latest active selection
        || jsonb_build_object(
          'dispatch_type', $3::text,
          'delay_reason', $6::text,
          'dispatch_status', $2::boolean,
          'dispatch_at', $5::timestamp
        )
      ),
      updated_at = now(),
      updated_by = $4
      WHERE id = $1
      RETURNING *;
    `;

      const { rows } = await pool.query(query, [
        id,
        dispatch_status,
        dispatch_type,
        userId,
        dispatch_at,
        delay_reason,
        userName,
      ]);

      return rows[0];
    } catch (error) {
      console.error("Error in updating dispatch info:", error);
      throw error;
    }
  }

  async updateInvoiceAndDispatchInfo(orderId, dispatchData, userId) {
    try {
      const { actual_dispatch_date, invoices, invoice_completed_at } = dispatchData;

      // 1. Fetch current invoice_and_dispatch from the database
      const fetchQuery = `SELECT invoice_and_dispatch, client_name, dispatch_type FROM public.sales_orders WHERE id = $1`;
      const { rows } = await pool.query(fetchQuery, [orderId]);

      if (rows.length === 0) {
        throw new Error("Sales order not found");
      }

      // 2. Parse existing data or initialize an empty structure
      let currentDispatchInfo = rows[0].invoice_and_dispatch || {};

      // Ensure the invoices array exists so we can safely push to it
      if (!currentDispatchInfo.invoices) {
        currentDispatchInfo.invoices = [];
      }

      // 3. Incrementally update fields based on what was passed in the request

      // If a new date is provided, update it
      if (actual_dispatch_date) {
        currentDispatchInfo.actual_dispatch_date = actual_dispatch_date;
      }

      let assignToStr = ``;

      if (invoice_completed_at) {
        // const invoiceGenerationCompletedStage = ORDER_STAGES.invoice_generation_completed_stage;
        const thankYouAndIntimationStage = ORDER_STAGES.thank_you_and_intimation_stage;
        currentDispatchInfo.invoice_completed_at = invoice_completed_at;
        assignToStr = `,assigned_to = (SELECT crm FROM public.customers WHERE company_name = public.sales_orders.client_name OR public.sales_orders.client_name::text = ANY(child_companies) LIMIT 1), order_status = '${thankYouAndIntimationStage}'`;

        const sendNotificationToCrm = async (order_id) => {
          try {
            const crmIdResult = await pool.query(
              `select c.crm from sales_orders so inner join customers c on so.client_name = c.company_name or so.client_name = any(c.child_companies)
          where so.id = $1`,
              [order_id]
            );

            if (crmIdResult.rows.length === 0 || crmIdResult.rows[0].crm === null) {
              throw new Error("Please Assign CRM First");
            }
            const crmId = crmIdResult.rows[0].crm;

            const notif = await createNotification(
              crmId,
              `Invoice & Dispatch Phase Completed for Order ID: ${orderId}.`,
              "invoice_and_dispatch_completed_notification_to_crm"
            );
            emitToUser(crmId, "new_notification", notif);
          } catch (error) {
            console.log("error while sending notification to crm: ", error);
          }
        };

        sendNotificationToCrm(orderId);
      }

      // If new invoices are provided, append them to the existing array
      if (invoices && Array.isArray(invoices) && invoices.length > 0) {
        // console.log("lskjdlsdfk -> ", invoices);

        // todo - save to overdue summary report
        const clientName = rows[0].client_name || null;
        const invoiceDate = invoices[0].dispatch_timestamp || null;
        const invoiceNo = invoices[0].invoice || null;
        const invoiceUrl = invoices[0].invoice_url || null;

        if (
          String(rows[0].dispatch_type || "")
            .trim()
            .toLowerCase() !== "advance"
        ) {
          const insertQuery = `INSERT INTO public.overdue_summary_report (
              sale_order_id, 
              invoice_date, 
              invoice_no, 
              client_name,
              balance,
              invoice_url
          ) 
          VALUES (
              $1,                   
              $2,            
              $3, 
              $4, 
              0,
              $5
          )`;

          await pool.query(insertQuery, [orderId, invoiceDate, invoiceNo, clientName, invoiceUrl]);
        }

        currentDispatchInfo.invoices = [...currentDispatchInfo.invoices, ...invoices];
      }

      // 4. Save the merged data back to the database
      const updateQuery = `
      UPDATE public.sales_orders
      SET 
        invoice_and_dispatch = $1::jsonb,
        updated_at = now(),
        updated_by = $2
        ${assignToStr}
      WHERE id = $3
      RETURNING *;
    `;

      // We stringify the JSON object before sending it to the parameterized query
      const updateResult = await pool.query(updateQuery, [
        JSON.stringify(currentDispatchInfo),
        userId,
        orderId,
      ]);

      return updateResult.rows[0];
    } catch (error) {
      console.error("Error in updateDispatchInfo: ", error);
      throw error;
    }
  }

  async getInvoiceExecutiveCompletedData(userId, page = 1, requestedPageSize = 25, search = "") {
    try {
      const requestedPage = Number(page);
      const safePage = Number.isInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
      const parsedPageSize = Number(requestedPageSize);
      const pageSize =
        Number.isInteger(parsedPageSize) && parsedPageSize >= 10 && parsedPageSize <= 100
          ? parsedPageSize
          : 25;
      const offset = (safePage - 1) * pageSize;
      const searchTerm = String(search).trim();
      const searchClause = searchTerm
        ? " AND (client_name ILIKE $1 OR sales_person_name ILIKE $1)"
        : "";
      const filterValues = searchTerm ? [`%${searchTerm}%`] : [];
      const limitParameter = filterValues.length + 1;
      const searchPredicate = searchTerm
        ? "client_name ILIKE $1 OR sales_person_name ILIKE $1"
        : "TRUE";
      const query = `
        SELECT * FROM public.sales_orders
        WHERE invoice_and_dispatch->>'invoice_completed_at' IS NOT NULL
          ${searchClause}
        ORDER BY id DESC
        LIMIT $${limitParameter} OFFSET $${limitParameter + 1}
      `;
      const countQuery = `
        SELECT COUNT(*) AS total_count,
          COUNT(*) FILTER (WHERE ${searchPredicate}) AS total_items
        FROM public.sales_orders
        WHERE invoice_and_dispatch->>'invoice_completed_at' IS NOT NULL
      `;
      const [countResult, ordersResult] = await Promise.all([
        pool.query(countQuery, filterValues),
        pool.query(query, [...filterValues, pageSize, offset]),
      ]);
      const totalItems = Number(countResult.rows[0]?.total_items || 0);
      return {
        orders: ordersResult.rows,
        pagination: {
          page: safePage,
          pageSize,
          totalItems,
          totalCount: Number(countResult.rows[0]?.total_count || 0),
          totalPages: Math.ceil(totalItems / pageSize),
        },
      };
    } catch (error) {
      console.log("error in getting so generation request data: ", error);
      throw error;
    }
  }

  // async createComplaintForSaleOrder(saleOrderId, data, userId) {
  //   try {
  //     const {
  //       description,
  //       documents,
  //       contact_person_name,
  //       contact_person_number,
  //       priority_level,
  //       remark,
  //     } = data;

  //     if (!description?.trim()) {
  //       throw new Error("Description is required");
  //     }

  //     if (!priority_level?.trim()) {
  //       throw new Error("Priority level is required");
  //     }

  //     // const orderExists = await pool.query(
  //     //   `
  //     // SELECT id
  //     // FROM sales_orders
  //     // WHERE id = $1
  //     // `,
  //     //   [saleOrderId]
  //     // );

  //     const orderExists = await pool.query(
  //       `
  //     SELECT
  //       id,
  //       delivery_and_weight->>'quality_confirmation_status' AS quality_confirmation_status
  //     FROM sales_orders
  //     WHERE id = $1
  //     `,
  //       [saleOrderId]
  //     );

  //     if (!orderExists.rows.length) {
  //       throw new Error("Sales order not found");
  //     }

  //     const qualityConfirmationStatus = orderExists.rows[0].quality_confirmation_status;

  //     // Complaint TAT calculation
  //     const isWithinTat = qualityConfirmationStatus === "No within TAT";

  //     const { rows } = await pool.query(
  //       `
  //     INSERT INTO complaint_info (
  //       sale_order_id,
  //       description,
  //       documents,
  //       contact_person_name,
  //       contact_person_number,
  //       priority_level,
  //       remark,
  //        is_within_tat,
  //       created_by,
  //       updated_by
  //     )
  //     VALUES (
  //       $1,$2,$3,$4,$5,$6,$7,$8,$9,$10
  //     )
  //     RETURNING *;
  //     `,
  //       [
  //         saleOrderId,
  //         description,
  //         JSON.stringify(documents || []),
  //         // documents || [],
  //         contact_person_name || null,
  //         contact_person_number || null,
  //         priority_level,
  //         remark || null,
  //         isWithinTat,
  //         userId,
  //         userId,
  //       ]
  //     );

  //     return rows[0];
  //   } catch (error) {
  //     console.error("Error in createComplaintForSaleOrder:", error);
  //     throw error;
  //   }
  // }

  async createComplaintForSaleOrder(saleOrderId, data, userId) {
    try {
      const {
        description,
        documents,
        contact_person_name,
        contact_person_number,
        priority_level,
        remark,
        quality_confirmation_status,
      } = data;

      if (!description?.trim()) {
        throw new Error("Description is required");
      }

      if (!priority_level?.trim()) {
        throw new Error("Priority level is required");
      }

      const orderExists = await pool.query(
        `
      SELECT
        id,
        delivery_and_weight->>'quality_confirmation_status' AS quality_confirmation_status
      FROM sales_orders
      WHERE id = $1
      `,
        [saleOrderId]
      );

      if (!orderExists.rows.length) {
        throw new Error("Sales order not found");
      }
      const existingQualityStatus = orderExists.rows[0].quality_confirmation_status;

      const qualityConfirmationStatus = existingQualityStatus?.trim()
        ? existingQualityStatus
        : quality_confirmation_status;

      const isWithinTat = qualityConfirmationStatus?.trim().toLowerCase() === "no within tat";

      const { rows } = await pool.query(
        `
      INSERT INTO complaint_info (
        sale_order_id,
        description,
        documents,
        contact_person_name,
        contact_person_number,
        priority_level,
        remark,
        is_within_tat,
        created_by,
        updated_by
      )
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
      RETURNING *;
      `,
        [
          saleOrderId,
          description,
          JSON.stringify(documents || []),
          contact_person_name || null,
          contact_person_number || null,
          priority_level,
          remark || null,
          isWithinTat,
          userId,
          userId,
        ]
      );

      return rows[0];
    } catch (error) {
      console.error("Error in createComplaintForSaleOrder:", error);
      throw error;
    }
  }

  async getAllComplaintsForSaleOrder(saleOrderId) {
    try {
      const { rows } = await pool.query(
        `
      SELECT *
      FROM complaint_info
      WHERE sale_order_id = $1
      ORDER BY created_at DESC
      `,
        [saleOrderId]
      );

      return rows;
    } catch (error) {
      console.error("Error in getAllComplaintsForSaleOrder:", error);
      throw error;
    }
  }

  async getComplaintDetailsForSaleOrder(saleOrderId, complaintId) {
    try {
      const { rows } = await pool.query(
        `
      SELECT *
      FROM complaint_info
      WHERE complaint_id = $1
      AND sale_order_id = $2
      `,
        [complaintId, saleOrderId]
      );

      if (!rows.length) {
        throw new Error("Complaint not found");
      }

      return rows[0];
    } catch (error) {
      console.error("Error in getComplaintDetailsForSaleOrder:", error);
      throw error;
    }
  }

  async updateComplaintDetailsForSaleOrder(saleOrderId, complaintId, data, userId) {
    try {
      const {
        description,
        documents,
        contact_person_name,
        contact_person_number,
        priority_level,
        remark,
        remark_final,
      } = data;

      const complaintExists = await pool.query(
        `
      SELECT complaint_id
      FROM complaint_info
      WHERE complaint_id = $1
      AND sale_order_id = $2
      `,
        [complaintId, saleOrderId]
      );

      if (!complaintExists.rows.length) {
        throw new Error("Complaint not found");
      }

      const { rows } = await pool.query(
        `
      UPDATE complaint_info
      SET
        description = $1,
        documents = $2,
        contact_person_name = $3,
        contact_person_number = $4,
        priority_level = $5,
        remark = $6,
        remark_final = $10,
        updated_by = $7,
        updated_at = NOW()
      WHERE complaint_id = $8
      AND sale_order_id = $9
      RETURNING *;
      `,
        [
          description,
          JSON.stringify(documents || []),
          contact_person_name || null,
          contact_person_number || null,
          priority_level,
          remark || null,
          userId,
          complaintId,
          saleOrderId,
          remark_final || null,
        ]
      );

      return rows[0];
    } catch (error) {
      console.error("Error in updateComplaintDetailsForSaleOrder:", error);
      throw error;
    }
  }

  async addVehicleAndInvoiceDataToComplaint(
    saleOrderId,
    complaintId,
    data = {},
    files = {},
    userId = null
  ) {
    try {
      const existingComp = await pool.query(
        `SELECT replacement_info FROM complaint_info WHERE complaint_id = $1 AND sale_order_id = $2`,
        [complaintId, saleOrderId]
      );
      if (existingComp.rows.length === 0) {
        throw Object.assign(new Error("Complaint not found for this sales order"), {
          statusCode: 404,
        });
      }

      const existing = existingComp.rows[0].replacement_info || {};
      const nowIso = new Date().toISOString();
      const s3Folder = (folderName) =>
        `${config.branding.companyName}/complaints/${complaintId}/${folderName}`;

      // Upload single-file fields in parallel
      const uploadFields = async (fieldMap) => {
        const entries = await Promise.all(
          Object.entries(fieldMap).map(async ([fileKey, { targetKey, folderName }]) => {
            const file = files?.[fileKey]?.[0];
            return file ? [targetKey, await uploadFileToS3(file, s3Folder(folderName))] : null;
          })
        );
        return Object.fromEntries(entries.filter(Boolean));
      };

      const patchObj = {};

      // 1. Dispatch Information -> replacement_info.dispatch_info
      if (data.dispatch_type) {
        if (!data.delay_reason) {
          throw Object.assign(new Error("delay_reason is required"), { statusCode: 400 });
        }
        const prevDispatch = existing.dispatch_info;
        const history = prevDispatch?.dispatch_type
          ? [...(prevDispatch.history || []), { ...prevDispatch, history: undefined }]
          : prevDispatch?.history || [];

        patchObj.dispatch_info = {
          dispatch_type: data.dispatch_type,
          dispatch_status: data.dispatch_status === "true" || data.dispatch_status === true,
          delay_reason: data.delay_reason,
          dispatch_at: data.dispatch_at || nowIso,
          history,
          updated_by: userId,
          updated_at: nowIso,
        };
      }

      // 2. Arrange Vehicles -> replacement_info.vehicle_arrangement
      const vehicleUploads = await uploadFields({
        all_bundles_image: {
          targetKey: "all_bundles_image",
          folderName: "all-bundles-image",
        },
        driver_and_vehicle_number_image: {
          targetKey: "driver_and_vehicle_number_image",
          folderName: "driver-and-vehicle-number",
        },
        driver_license_image: {
          targetKey: "driver_license_image",
          folderName: "driver-license",
        },
        empty_vehicle_image: {
          targetKey: "empty_vehicle_image",
          folderName: "empty-vehicle",
        },
      });

      if (data.vehicle_no || Object.keys(vehicleUploads).length > 0) {
        patchObj.vehicle_arrangement = {
          ...(existing.vehicle_arrangement || {}),
          ...(data.vehicle_no ? { vehicle_no: data.vehicle_no.trim() } : {}),
          ...(data.actual_deliver_date ? { actual_deliver_date: data.actual_deliver_date } : {}),
          ...vehicleUploads,
          updated_by: userId,
          updated_at: nowIso,
        };
      }

      // 3. Dispatch & Invoice (including Bilty & Kanta Parchi) -> replacement_info.invoice_and_dispatch
      const dispatchUploads = await uploadFields({
        bilty_pdf: { targetKey: "bilty_url", folderName: "bilty-pdf" },
        kanta_parchi: { targetKey: "kanta_parchi_url", folderName: "kanta-parchi-pdf" },
        invoice_pdf: { targetKey: "invoice_url", folderName: "invoice-pdf" },
      });
      const hasInvoiceForm = Boolean(
        data.invoice_no || data.actual_dispatch_date || dispatchUploads.invoice_url
      );

      if (
        hasInvoiceForm &&
        (!data.actual_dispatch_date || !data.invoice_no || !dispatchUploads.invoice_url)
      ) {
        throw Object.assign(
          new Error("actual_dispatch_date, invoice_no, and invoice_pdf are required"),
          { statusCode: 400 }
        );
      }

      if (hasInvoiceForm || dispatchUploads.bilty_url || dispatchUploads.kanta_parchi_url) {
        const completedAt = data.invoice_completed_at || nowIso;
        const { invoice_url, ...docUrls } = dispatchUploads;

        patchObj.invoice_and_dispatch = {
          ...(existing.invoice_and_dispatch || {}),
          ...docUrls,
          ...(hasInvoiceForm
            ? {
                actual_dispatch_date: data.actual_dispatch_date,
                invoice_completed_at: completedAt,
                invoices: [
                  {
                    invoice: data.invoice_no.trim(),
                    quantity_dispatched: parseFloat(data.quantity_dispatched) || 0,
                    invoice_url,
                    dispatch_timestamp: completedAt,
                  },
                ],
              }
            : {}),
          updated_by: userId,
          updated_at: nowIso,
        };
      }

      // 4. Receiving Proof -> replacement_info.receiving_details
      const receivingFiles = files?.receiving_proof_files || [];
      const hasReceivingPayload =
        receivingFiles.length > 0 ||
        Boolean(files?.receiving_kanta_parchi?.[0]) ||
        data.receiving_documents !== undefined ||
        Boolean(data.receiving_kanta_parchi_url);

      if (hasReceivingPayload) {
        let existingReceivingUrls = [];
        if (data.receiving_documents) {
          try {
            const parsed = JSON.parse(data.receiving_documents);
            if (Array.isArray(parsed)) existingReceivingUrls = parsed;
          } catch {
            existingReceivingUrls = existing.receiving_details?.documents || [];
          }
        }

        const [uploadedProofUrls, kantaUpload] = await Promise.all([
          Promise.all(
            receivingFiles.map((file) => uploadFileToS3(file, s3Folder("receiving-proof")))
          ),
          uploadFields({
            receiving_kanta_parchi: {
              targetKey: "receiving_kanta_parchi_url",
              folderName: "receiving-kanta-parchi",
            },
          }),
        ]);

        patchObj.receiving_details = {
          ...(existing.receiving_details || {}),
          documents: [...existingReceivingUrls, ...uploadedProofUrls],
          receiving_kanta_parchi_url:
            kantaUpload.receiving_kanta_parchi_url ||
            data.receiving_kanta_parchi_url ||
            existing.receiving_details?.receiving_kanta_parchi_url ||
            null,
          completion_timestamp: data.receiving_completed_at || nowIso,
          updated_by: userId,
          updated_at: nowIso,
        };
      }

      // 5. Delivery & Weight & Quality -> replacement_info.delivery_and_weight
      if (data.delivery_status || data.weight_difference_in_kg !== undefined) {
        const parsedWeight = parseFloat(data.weight_difference_in_kg);
        if (isNaN(parsedWeight)) {
          throw Object.assign(new Error("Valid weight_difference_in_kg is required"), {
            statusCode: 400,
          });
        }
        const prevDelivery = existing.delivery_and_weight || {};
        patchObj.delivery_and_weight = {
          ...prevDelivery,
          delivery_status: data.delivery_status || prevDelivery.delivery_status || "Not Delivered",
          weight_difference_in_kg: parsedWeight,
          settlement: data.settlement || prevDelivery.settlement || "Settled",
          actual_delivery_timestamp:
            prevDelivery.actual_delivery_timestamp || data.actual_delivery_timestamp || nowIso,
          actual_delivery_date:
            prevDelivery.actual_delivery_date || data.actual_delivery_timestamp || nowIso,
          quality_confirmation_status: data.quality_confirmation_status || null,
          quality_confirmation_timestamp: data.quality_confirmation_timestamp || null,
          updated_by: userId,
          updated_at: nowIso,
        };
      }

      // 6. Payment Information -> replacement_info.payment_status
      if (data.payment_status !== undefined) {
        const isPaid = data.payment_status === "true" || data.payment_status === true;
        patchObj.payment_status = {
          ...(existing.payment_status || {}),
          payment_status: isPaid,
          payment_status_marked_at: isPaid ? data.payment_status_marked_at || nowIso : null,
          payment_done_at: data.payment_done_at || null,
          under_one_lakh: data.under_one_lakh === "true" || data.under_one_lakh === true,
          is_interest_note_issue:
            data.is_interest_note_issue === "true" || data.is_interest_note_issue === true,
          updated_by: userId,
          updated_at: nowIso,
        };
      }

      if (Object.keys(patchObj).length === 0) {
        throw Object.assign(new Error("No replacement data provided"), { statusCode: 400 });
      }

      const result = await pool.query(
        `UPDATE complaint_info
       SET replacement_info = COALESCE(replacement_info, '{}'::jsonb) || $1::jsonb,
           updated_at = NOW()
       WHERE complaint_id = $2 AND sale_order_id = $3
       RETURNING *;`,
        [JSON.stringify(patchObj), complaintId, saleOrderId]
      );

      return result.rows[0];
    } catch (error) {
      console.error("Error in addVehicleAndInvoiceDataToComplaint:", error);
      throw error;
    }
  }

  async deleteComplaintForSaleOrder(saleOrderId, complaintId) {
    try {
      const { rowCount } = await pool.query(
        `
      DELETE FROM complaint_info
      WHERE complaint_id = $1
      AND sale_order_id = $2
      `,
        [complaintId, saleOrderId]
      );

      if (!rowCount) {
        throw new Error("Complaint not found");
      }

      return true;
    } catch (error) {
      console.error("Error in deleteComplaintForSaleOrder:", error);
      throw error;
    }
  }

  async updateCallActionInformation(id, userId, body) {
    try {
      const { action_done_at, visit_status } = body;

      // Dynamically build the payload
      const callActionPayload = {};
      let newComplaintStatus = null; // Defaults to null (no change to status)

      if (action_done_at !== undefined) {
        callActionPayload.action_done_at = action_done_at;

        // Since action_done_at is provided, we set the string for the DB to update
        newComplaintStatus = "Call Action Done";
      }

      if (visit_status !== undefined) {
        callActionPayload.visit_status = visit_status;

        if (visit_status === "Required") {
          newComplaintStatus = "Plant Visit Required";
        } else {
          newComplaintStatus = "Call Action Done";
        }
      }

      // Prevent database call if nothing was actually sent
      if (Object.keys(callActionPayload).length === 0) {
        throw new Error("No valid call action fields provided for update.");
      }

      const query = `
        UPDATE public.complaint_info
        SET call_action = COALESCE(call_action, '{}'::jsonb) || $2::jsonb,
            complaint_status = COALESCE($4, complaint_status), 
            updated_at = now(),
            updated_by = $1
        WHERE complaint_id = $3
        RETURNING *;
      `;

      const values = [
        userId,
        JSON.stringify(callActionPayload), // $2: The JSON object
        id, // $3: complaint_id
        newComplaintStatus, // $4: The VARCHAR status (or null)
      ];

      const { rows } = await pool.query(query, values);

      return rows.length ? rows[0] : null;
    } catch (error) {
      console.error("error in updating call action information: ", error);
      throw error;
    }
  }

  // async getCrmKpiTotalDispatchPlanByDate() {
  //   const query = `
  //   SELECT
  //     id AS order_id,
  //     sale_order_generation->'sale_order_details'->>'orderno' AS order_no,
  //     client_name,
  //     created_at,
  //     delivery_date::date::text AS delivery_date,
  //     NULLIF(BTRIM(vehicle_arrangement->>'actual_deliver_date'), '') IS NULL AS is_pending
  //   FROM public.sales_orders
  //   WHERE delivery_date IS NOT NULL
  //     AND delivery_date::date <= (NOW() AT TIME ZONE 'Asia/Kolkata')::date
  //     AND LOWER(BTRIM(COALESCE(rod_size, ''))) <> 'dross'
  //     AND dispatch_info->>'dispatch_type' IS DISTINCT FROM 'Order Cancel'
  //   ORDER BY delivery_date::date, id;
  // `;

  //   const addDays = (dateString, days) => {
  //     const date = new Date(`${dateString}T00:00:00Z`);
  //     date.setUTCDate(date.getUTCDate() + days);
  //     return date.toISOString().slice(0, 10);
  //   };

  //   const getWeekStart = (dateString) => {
  //     const parts = getISTComponents(dateString);
  //     if (!parts) return null;

  //     const date = new Date(Date.UTC(parts.year, parts.month, parts.day));
  //     date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  //     return date.toISOString().slice(0, 10);
  //   };

  //   try {
  //     const { weekStart: currentWeekStart } = getCurrentKpiWeekDates();
  //     const { rows } = await pool.query(query);
  //     const groups = new Map();

  //     const addToGroup = (date, row, originalPlanDate = null) => {
  //       if (!groups.has(date)) {
  //         groups.set(date, { date, plannedOrders: 0, details: [] });
  //       }

  //       const group = groups.get(date);
  //       group.plannedOrders += 1;
  //       group.details.push({
  //         order_id: row.order_id,
  //         order_no: row.order_no,
  //         client_name: row.client_name,
  //         created_at: row.created_at,
  //         ...(originalPlanDate && {
  //           is_carry_forward: true,
  //           original_plan_date: originalPlanDate,
  //         }),
  //       });
  //     };

  //     for (const row of rows) {
  //       const targetDate = getPlannedDeliveryTargetDate(row.delivery_date, WORK_CONFIG);
  //       const plannedDate = targetDate ? getISTComponents(targetDate)?.dateString : null;

  //       if (!plannedDate) continue;

  //       // Original planned date par har order count hoga
  //       addToGroup(plannedDate, row);

  //       // actual_deliver_date mil gayi to carry forward nahi hoga
  //       if (!row.is_pending) continue;

  //       const originalWeekStart = getWeekStart(plannedDate);
  //       if (!originalWeekStart || originalWeekStart >= currentWeekStart) continue;

  //       // Current week tak har agle week mein carry forward
  //       for (
  //         let week = addDays(originalWeekStart, 7);
  //         week <= currentWeekStart;
  //         week = addDays(week, 7)
  //       ) {
  //         addToGroup(addDays(week, 3), row, plannedDate);
  //       }
  //     }

  //     return [...groups.values()].sort((a, b) => a.date.localeCompare(b.date));
  //   } catch (error) {
  //     console.error("Error loading Total Dispatch plan by date:", error);
  //     throw error;
  //   }
  // }

  // async getCrmKpiTotalDispatchPlanByDate() {
  //   const addDays = (dateString, days) => {
  //     const date = new Date(`${dateString}T00:00:00Z`);
  //     date.setUTCDate(date.getUTCDate() + days);
  //     return date.toISOString().slice(0, 10);
  //   };

  //   const getWeekStart = (dateString) => {
  //     const parts = getISTComponents(dateString);
  //     if (!parts) return null;

  //     const date = new Date(Date.UTC(parts.year, parts.month, parts.day));
  //     date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  //     return date.toISOString().slice(0, 10);
  //   };

  //   try {
  //     const { weekStart: currentWeekStart } = getCurrentKpiWeekDates();
  //     const currentWeekEnd = addDays(currentWeekStart, 6);
  //     const todayIst = getISTComponents(new Date().toISOString())?.dateString;

  //     const query = `
  //     SELECT
  //       id AS order_id,
  //       sale_order_generation->'sale_order_details'->>'orderno' AS order_no,
  //       client_name,
  //       created_at,
  //       delivery_date::date::text AS planned_delivery_date,
  //       NULLIF(BTRIM(dispatch_info->>'dispatch_at'), '') AS actual_delivery_date,
  //       NULLIF(BTRIM(vehicle_arrangement->>'actual_deliver_date'), '') IS NULL AS is_pending
  //     FROM public.sales_orders
  //     WHERE delivery_date IS NOT NULL
  //       AND delivery_date::date <> $3::date
  //       AND LOWER(BTRIM(COALESCE(rod_size, ''))) <> 'dross'
  //       AND COALESCE(BTRIM(dispatch_info->>'dispatch_type'), '') <> 'Order Cancel'
  //       AND (
  //         (delivery_date::date BETWEEN $1::date AND $2::date)
  //         OR
  //         (
  //           delivery_date::date < $1::date
  //           AND (
  //             NULLIF(BTRIM(dispatch_info->>'dispatch_at'), '') IS NULL
  //             OR (
  //               NULLIF(BTRIM(dispatch_info->>'dispatch_at'), '') IS NOT NULL
  //               AND ((dispatch_info->>'dispatch_at')::timestamp AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date
  //                   BETWEEN $1::date AND $2::date
  //             )
  //           )
  //         )
  //       )
  //     ORDER BY delivery_date::date, id;
  //   `;

  //     const { rows } = await pool.query(query, [currentWeekStart, currentWeekEnd, todayIst]);

  //     const groups = new Map();

  //     const addToGroup = (date, row, originalPlanDate = null) => {
  //       if (!groups.has(date)) {
  //         groups.set(date, { date, plannedOrders: 0, details: [] });
  //       }

  //       const group = groups.get(date);
  //       group.plannedOrders += 1;
  //       group.details.push({
  //         order_id: row.order_id,
  //         order_no: row.order_no,
  //         client_name: row.client_name,
  //         created_at: row.created_at,
  //         planned_delivery_date: row.planned_delivery_date,
  //         actual_delivery_date: row.actual_delivery_date || null,
  //         ...(originalPlanDate && {
  //           is_carry_forward: true,
  //           original_plan_date: originalPlanDate,
  //         }),
  //       });
  //     };

  //     for (const row of rows) {
  //       const targetDate = getPlannedDeliveryTargetDate(row.planned_delivery_date, WORK_CONFIG);
  //       const plannedDate = targetDate ? getISTComponents(targetDate)?.dateString : null;

  //       if (!plannedDate || plannedDate === todayIst) continue;

  //       addToGroup(plannedDate, row);

  //       if (!row.is_pending) continue;

  //       const originalWeekStart = getWeekStart(plannedDate);
  //       if (!originalWeekStart || originalWeekStart >= currentWeekStart) continue;

  //       for (
  //         let week = addDays(originalWeekStart, 7);
  //         week <= currentWeekStart;
  //         week = addDays(week, 7)
  //       ) {
  //         const carryDate = addDays(week, 3);
  //         if (carryDate !== todayIst) {
  //           addToGroup(carryDate, row, plannedDate);
  //         }
  //       }
  //     }

  //     return [...groups.values()].sort((a, b) => a.date.localeCompare(b.date));
  //   } catch (error) {
  //     console.error("Error loading Total Dispatch plan by date:", error);
  //     throw error;
  //   }
  // }

  //   async getCrmKpiTotalDispatchActualByDate() {
  //     // const query = `
  //     //   WITH raw_dispatch_events AS (
  //     //     SELECT
  //     //       so.id AS order_id,
  //     //       so.sale_order_generation->'sale_order_details'->>'orderno' AS order_no,
  //     //       so.client_name,
  //     //       so.created_at AS order_created_at,
  //     //       NULLIF(BTRIM(event.item->>'dispatch_at'), '')::timestamp AS dispatch_at,
  //     //       event.item->>'delay_reason' AS delay_reason
  //     //     FROM public.sales_orders so
  //     //     CROSS JOIN LATERAL jsonb_array_elements(
  //     //       CASE
  //     //         WHEN jsonb_typeof(so.dispatch_info->'history') = 'array'
  //     //           THEN so.dispatch_info->'history'
  //     //         ELSE '[]'::jsonb
  //     //       END
  //     //     ) AS event(item)
  //     //     WHERE event.item->>'dispatch_type' = 'Dispatched'
  //     //       AND event.item->>'dispatch_status' = 'true'
  //     //       AND NULLIF(BTRIM(event.item->>'dispatch_at'), '') IS NOT NULL

  //     //     UNION ALL

  //     //     SELECT
  //     //       so.id AS order_id,
  //     //       so.sale_order_generation->'sale_order_details'->>'orderno' AS order_no,
  //     //       so.client_name,
  //     //       so.created_at AS order_created_at,
  //     //       NULLIF(BTRIM(so.dispatch_info->>'dispatch_at'), '')::timestamp AS dispatch_at,
  //     //       so.dispatch_info->>'delay_reason' AS delay_reason
  //     //     FROM public.sales_orders so
  //     //     WHERE so.dispatch_info->>'dispatch_type' = 'Dispatched'
  //     //       AND so.dispatch_info->>'dispatch_status' = 'true'
  //     //       AND NULLIF(BTRIM(so.dispatch_info->>'dispatch_at'), '') IS NOT NULL
  //     //       AND CASE
  //     //         WHEN jsonb_typeof(so.dispatch_info->'history') = 'array'
  //     //           THEN jsonb_array_length(so.dispatch_info->'history') = 0
  //     //         ELSE TRUE
  //     //       END
  //     //   ),
  //     //   valid_events AS (
  //     //     SELECT
  //     //       order_id,
  //     //       order_no,
  //     //       client_name,
  //     //       order_created_at,
  //     //       dispatch_at::date AS dispatch_date,
  //     //       dispatch_at,
  //     //       delay_reason
  //     //     FROM raw_dispatch_events
  //     //     WHERE dispatch_at IS NOT NULL
  //     //   ),
  //     //   one_order_per_week AS (
  //     //     SELECT DISTINCT ON (
  //     //       order_id,
  //     //       DATE_TRUNC('week', dispatch_date)::date
  //     //     )
  //     //       order_id,
  //     //       order_no,
  //     //       client_name,
  //     //       order_created_at,
  //     //       dispatch_date,
  //     //       dispatch_at,
  //     //       delay_reason
  //     //     FROM valid_events
  //     //     ORDER BY
  //     //       order_id,
  //     //       DATE_TRUNC('week', dispatch_date)::date,
  //     //       dispatch_date,
  //     //       dispatch_at
  //     //   )
  //     //   SELECT
  //     //     dispatch_date::text AS date,
  //     //     order_id,
  //     //     order_no,
  //     //     client_name,
  //     //     order_created_at,
  //     //     dispatch_at,
  //     //     delay_reason
  //     //   FROM one_order_per_week
  //     //   ORDER BY dispatch_date, order_id;
  //     // `;

  //     const query = `
  //   SELECT
  //     so.id AS order_id,
  //     so.sale_order_generation->'sale_order_details'->>'orderno' AS order_no,
  //     so.client_name,
  //     so.created_at AS order_created_at,
  //     NULLIF(BTRIM(so.vehicle_arrangement->>'actual_deliver_date'), '')
  //       AS actual_deliver_date,
  //     so.dispatch_info->>'delay_reason' AS delay_reason
  //   FROM public.sales_orders so
  //   WHERE NULLIF(
  //     BTRIM(so.vehicle_arrangement->>'actual_deliver_date'),
  //     ''
  //   ) IS NOT NULL
  //     AND so.dispatch_info->>'dispatch_type' IS DISTINCT FROM 'Order Cancel'
  //     AND LOWER(BTRIM(COALESCE(so.rod_size, ''))) <> 'dross'
  //   ORDER BY so.id;
  // `;

  //     try {
  //       const { rows } = await pool.query(query);
  //       const groups = new Map();

  //       // for (const row of rows) {
  //       //   if (!groups.has(row.date)) {
  //       //     groups.set(row.date, {
  //       //       date: row.date,
  //       //       actualOrders: 0,
  //       //       onTimeOrders: 0,
  //       //       clientDelayOrders: 0,
  //       //       factoryDelayOrders: 0,
  //       //       details: [],
  //       //     });
  //       //   }

  //       //   const group = groups.get(row.date);
  //       //   const reason = String(row.delay_reason || "").trim().toLowerCase();

  //       //   group.actualOrders += 1;
  //       //   if (reason === "on time") group.onTimeOrders += 1;
  //       //   if (reason === "client") group.clientDelayOrders += 1;
  //       //   if (reason === "factory") group.factoryDelayOrders += 1;

  //       //   group.details.push({
  //       //     order_id: row.order_id,
  //       //     order_no: row.order_no,
  //       //     client_name: row.client_name,
  //       //     created_at: row.order_created_at,
  //       //     dispatch_at: row.dispatch_at,
  //       //     delay_reason: row.delay_reason,
  //       //   });
  //       // }

  //       for (const row of rows) {
  //         const date = getISTComponents(row.actual_deliver_date)?.dateString;

  //         if (!date) {
  //           throw new Error(
  //             `Invalid Dispatch / Transport actual date for sales order ${row.order_id}.`
  //           );
  //         }

  //         if (!groups.has(date)) {
  //           groups.set(date, {
  //             date,
  //             actualOrders: 0,
  //             onTimeOrders: 0,
  //             clientDelayOrders: 0,
  //             factoryDelayOrders: 0,
  //             details: [],
  //           });
  //         }

  //         const group = groups.get(date);
  //         const reason = String(row.delay_reason || "")
  //           .trim()
  //           .toLowerCase();

  //         group.actualOrders += 1;
  //         if (reason === "on time") group.onTimeOrders += 1;
  //         if (reason === "client") group.clientDelayOrders += 1;
  //         if (reason === "factory") group.factoryDelayOrders += 1;

  //         group.details.push({
  //           order_id: row.order_id,
  //           order_no: row.order_no,
  //           client_name: row.client_name,
  //           created_at: row.order_created_at,
  //           actual_deliver_date: row.actual_deliver_date,
  //           delay_reason: row.delay_reason,
  //         });
  //       }

  //       return [...groups.values()];
  //     } catch (error) {
  //       console.error("Error loading Total Dispatch actual by date:", error);
  //       throw error;
  //     }
  //   }

  async getCrmKpiTotalDispatchActualByDate() {
    const addDays = (dateString, days) => {
      const date = new Date(`${dateString}T00:00:00Z`);
      date.setUTCDate(date.getUTCDate() + days);
      return date.toISOString().slice(0, 10);
    };

    try {
      const { weekStart: currentWeekStart } = getCurrentKpiWeekDates();
      const currentWeekEnd = addDays(currentWeekStart, 6);

      const query = `
      SELECT
        so.id AS order_id,
        so.sale_order_generation->'sale_order_details'->>'orderno' AS order_no,
        so.client_name,
        so.created_at,
        so.delivery_date::date::text AS planned_delivery_date,
        NULLIF(BTRIM(so.invoice_and_dispatch->>'actual_dispatch_date'), '') AS actual_delivery_date,
        so.dispatch_info->>'delay_reason' AS delay_reason
      FROM public.sales_orders so
      WHERE NULLIF(BTRIM(so.invoice_and_dispatch->>'actual_dispatch_date'), '') IS NOT NULL
        AND LOWER(BTRIM(COALESCE(so.rod_size, ''))) <> 'dross'
        AND COALESCE(BTRIM(so.dispatch_info->>'dispatch_type'), '') <> 'Order Cancel'
        AND (
          CASE
            WHEN LENGTH(BTRIM(so.invoice_and_dispatch->>'actual_dispatch_date')) <= 10
              THEN (so.invoice_and_dispatch->>'actual_dispatch_date')::date
            ELSE ((so.invoice_and_dispatch->>'actual_dispatch_date')::timestamp AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date
          END
        ) BETWEEN $1::date AND $2::date
      ORDER BY actual_delivery_date, so.id;
    `;

      const { rows } = await pool.query(query, [currentWeekStart, currentWeekEnd]);

      return rows.map((row) => ({
        order_id: row.order_id,
        order_no: row.order_no,
        client_name: row.client_name,
        created_at: row.created_at,
        planned_delivery_date: row.planned_delivery_date,
        actual_delivery_date: row.actual_delivery_date,
        delay_reason: row.delay_reason,
      }));
    } catch (error) {
      console.error("Error loading Total Dispatch actual by date:", error);
      throw error;
    }
  }

  // async getCrmKpiTotalPaymentCollectionPlanByDate() {
  //   const addDays = (dateString, days) => {
  //     const date = new Date(`${dateString}T00:00:00Z`);
  //     date.setUTCDate(date.getUTCDate() + days);
  //     return date.toISOString().slice(0, 10);
  //   };

  //   const getWeekStart = (dateString) => {
  //     const parts = getISTComponents(dateString);
  //     if (!parts) return null;

  //     const date = new Date(Date.UTC(parts.year, parts.month, parts.day));
  //     date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  //     return date.toISOString().slice(0, 10);
  //   };

  //   try {
  //     const { weekStart: currentWeekStart } = getCurrentKpiWeekDates();
  //     const currentWeekEnd = addDays(currentWeekStart, 6);

  //     const query = `
  //       SELECT
  //         so.id AS order_id,
  //         so.sale_order_generation->'sale_order_details'->>'orderno' AS order_no,
  //         so.client_name,
  //         so.created_at,
  //         osr.invoice_date::date::text AS invoice_date,
  //         (osr.invoice_date::date + 10)::text AS planned_payment_date,
  //         (date_trunc('week', osr.invoice_date::date + 10))::date::text AS bucket_week_start,
  //         (date_trunc('week', osr.invoice_date::date + 10) + INTERVAL '6 days')::date::text AS bucket_week_end,
  //         osr.balance AS pending_balance,
  //         osr.is_collected,
  //         so.payment_status->>'payment_done_at' AS payment_done_at,
  //         so.payment_status->>'payment_status' AS payment_status
  //       FROM public.overdue_summary_report osr
  //       INNER JOIN public.sales_orders so
  //         ON so.invoice_and_dispatch->'invoices' @> jsonb_build_array(
  //           jsonb_build_object('invoice', osr.invoice_no)
  //         )
  //       WHERE osr.is_collected = false
  //         AND osr.is_deleted = false
  //         AND osr.invoice_date IS NOT NULL
  //         AND LOWER(BTRIM(COALESCE(so.rod_size, ''))) <> 'dross'
  //         AND COALESCE(BTRIM(so.dispatch_info->>'dispatch_type'), '') <> 'Order Cancel'
  //         AND (
  //           -- Current week planned payment dates
  //           ((osr.invoice_date::date + 10) BETWEEN $1::date AND $2::date)
  //           OR
  //           -- Previous-week orders where payment is still not done (payment_done_at is null)
  //           (
  //             (osr.invoice_date::date + 10) < $1::date
  //             AND NULLIF(BTRIM(so.payment_status->>'payment_done_at'), '') IS NULL
  //             AND COALESCE(BTRIM(so.payment_status->>'payment_status'), '') <> 'true'
  //           )
  //         )
  //       ORDER BY planned_payment_date, so.id;
  //     `;

  //     const { rows } = await pool.query(query, [currentWeekStart, currentWeekEnd]);

  //     const collectionPlan = [];

  //     const pushItem = (row, originalPlanDate = null) => {
  //       collectionPlan.push({
  //         order_id: row.order_id,
  //         order_no: row.order_no,
  //         client_name: row.client_name,
  //         created_at: row.created_at,
  //         invoice_date: row.invoice_date,
  //         bucket_week_start: row.bucket_week_start,
  //         bucket_week_end: row.bucket_week_end,
  //         pending_balance: Number(row.pending_balance ?? 0),
  //         planned_payment_date: originalPlanDate || row.planned_payment_date,
  //         payment_done_at: row.payment_done_at || null,
  //         payment_status: row.payment_status ?? row.is_collected,
  //         ...(originalPlanDate && {
  //           is_carry_forward: true,
  //           original_plan_date: originalPlanDate,
  //         }),
  //       });
  //     };

  //     for (const row of rows) {
  //       const plannedDate = getISTComponents(row.planned_payment_date)?.dateString;

  //       if (!plannedDate) {
  //         throw new Error(`Could not determine planned payment date for order ${row.order_id}`);
  //       }

  //       pushItem(row);

  //       const isUnpaid =
  //         !String(row.payment_done_at || "").trim() &&
  //         String(row.payment_status ?? "").trim() !== "true";

  //       if (!isUnpaid) continue;

  //       const originalWeekStart = getWeekStart(plannedDate);
  //       if (!originalWeekStart || originalWeekStart >= currentWeekStart) continue;

  //       for (
  //         let week = addDays(originalWeekStart, 7);
  //         week <= currentWeekStart;
  //         week = addDays(week, 7)
  //       ) {
  //         pushItem(row, plannedDate);
  //       }
  //     }

  //     return collectionPlan;
  //   } catch (error) {
  //     console.error("Error loading Payment Collection plan by date:", error);
  //     throw error;
  //   }
  // }

  async getCrmKpiTotalPaymentCollectionPlanByDate() {
    const addDays = (dateString, days) => {
      const date = new Date(`${dateString}T00:00:00Z`);
      date.setUTCDate(date.getUTCDate() + days);
      return date.toISOString().slice(0, 10);
    };

    const getWeekStart = (dateString) => {
      const parts = getISTComponents(dateString);
      if (!parts) return null;

      const date = new Date(Date.UTC(parts.year, parts.month, parts.day));
      date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
      return date.toISOString().slice(0, 10);
    };

    try {
      const { weekStart: currentWeekStart } = getCurrentKpiWeekDates();
      const currentWeekEnd = addDays(currentWeekStart, 6);

      const query = `
        SELECT *
        FROM (
          SELECT DISTINCT ON (osr.invoice_no)
            so.id AS order_id,
            so.sale_order_generation->'sale_order_details'->>'orderno' AS order_no,
            so.client_name,
            so.created_at,
            osr.invoice_no,
            osr.invoice_date::date::text AS invoice_date,
            (osr.invoice_date::date + 11)::text AS planned_payment_date,
            (date_trunc('week', osr.invoice_date::date + 11))::date::text AS bucket_week_start,
            (date_trunc('week', osr.invoice_date::date + 11) + INTERVAL '6 days')::date::text AS bucket_week_end,
            osr.balance AS pending_balance,
            osr.is_collected,
            so.payment_status->>'payment_done_at' AS payment_done_at,
            so.payment_status->>'payment_status' AS payment_status
          FROM public.overdue_summary_report osr
          INNER JOIN public.sales_orders so
            ON so.invoice_and_dispatch->'invoices' @> jsonb_build_array(
              jsonb_build_object('invoice', osr.invoice_no)
            )
          WHERE osr.is_collected = false
            AND osr.is_deleted = false
            AND osr.invoice_date IS NOT NULL
            AND LOWER(BTRIM(COALESCE(so.rod_size, ''))) <> 'dross'
            AND COALESCE(BTRIM(so.dispatch_info->>'dispatch_type'), '') <> 'Order Cancel'
            AND (
              -- Current week planned payment dates
              ((osr.invoice_date::date + 11) BETWEEN $1::date AND $2::date)
              OR
              -- Previous-week orders where payment is still not done
              (
                (osr.invoice_date::date + 11) < $1::date
                AND NULLIF(BTRIM(so.payment_status->>'payment_done_at'), '') IS NULL
                AND COALESCE(BTRIM(so.payment_status->>'payment_status'), '') <> 'true'
              )
            )
          ORDER BY osr.invoice_no, so.id, osr.invoice_date DESC
        ) AS unique_invoices
        ORDER BY planned_payment_date, order_id;
      `;
      const { rows } = await pool.query(query, [currentWeekStart, currentWeekEnd]);

      const collectionPlan = [];

      const pushItem = (row, originalPlanDate = null, week = null) => {
        collectionPlan.push({
          order_id: row.order_id,
          order_no: row.order_no,
          client_name: row.client_name,
          created_at: row.created_at,
          invoice_date: row.invoice_date,
          bucket_week_start: week || row.bucket_week_start,
          bucket_week_end: week ? addDays(week, 6) : row.bucket_week_end,
          pending_balance: Number(row.pending_balance ?? 0),
          planned_payment_date: week || row.planned_payment_date,
          payment_done_at: row.payment_done_at || null,
          payment_status: row.payment_status ?? row.is_collected,
          ...(originalPlanDate && {
            is_carry_forward: true,
            original_plan_date: originalPlanDate,
          }),
        });
      };

      for (const row of rows) {
        const plannedDate = getISTComponents(row.planned_payment_date)?.dateString;

        if (!plannedDate) {
          throw new Error(`Could not determine planned payment date for order ${row.order_id}`);
        }

        pushItem(row);

        const isUnpaid =
          !String(row.payment_done_at || "").trim() &&
          String(row.payment_status ?? "").trim() !== "true";

        if (!isUnpaid) continue;

        const originalWeekStart = getWeekStart(plannedDate);
        if (!originalWeekStart || originalWeekStart >= currentWeekStart) continue;

        for (
          let week = addDays(originalWeekStart, 7);
          week <= currentWeekStart;
          week = addDays(week, 7)
        ) {
          pushItem(row, plannedDate, week);
        }
      }

      return collectionPlan;
    } catch (error) {
      console.error("Error loading Payment Collection plan by date:", error);
      throw error;
    }
  }

  async getCrmKpiTotalPaymentCollectionActualByDate() {
    const query = `
      SELECT
        id AS order_id,
        sale_order_generation->'sale_order_details'->>'orderno' AS order_no,
        client_name,
        created_at,
        payment_status->>'payment_done_at' AS payment_done_at,
        invoice_and_dispatch->>'actual_dispatch_date' AS actual_dispatch_date
      FROM public.sales_orders
      WHERE NULLIF(
        BTRIM(payment_status->>'payment_done_at'),
        ''
      ) IS NOT NULL
        AND LOWER(BTRIM(COALESCE(rod_size, ''))) <> 'dross'
        AND dispatch_info->>'dispatch_type' IS DISTINCT FROM 'Order Cancel'
      ORDER BY id;
    `;

    try {
      const { rows } = await pool.query(query);
      const groups = new Map();

      for (const row of rows) {
        const paymentDate = getISTComponents(row.payment_done_at);

        if (!paymentDate?.rawDate) {
          throw new Error(`Invalid payment_done_at for sales order ${row.order_id}.`);
        }

        let plannedPaymentDate = null;
        let onTime = false;

        if (row.actual_dispatch_date) {
          const plannedDeadline = addWorkingHours(row.actual_dispatch_date, 99);

          if (!plannedDeadline) {
            throw new Error(
              `Could not calculate the planned payment deadline for sales order ${row.order_id}.`
            );
          }

          plannedPaymentDate = getISTComponents(plannedDeadline)?.dateString || null;

          onTime = paymentDate.rawDate <= plannedDeadline;
        }

        const date = paymentDate.dateString;

        if (!groups.has(date)) {
          groups.set(date, {
            date,
            actualPayments: 0,
            onTimePayments: 0,
            details: [],
          });
        }

        const group = groups.get(date);

        group.actualPayments += 1;

        if (onTime) {
          group.onTimePayments += 1;
        }

        group.details.push({
          order_id: row.order_id,
          order_no: row.order_no,
          client_name: row.client_name,
          created_at: row.created_at,
          payment_done_at: row.payment_done_at,
          actual_dispatch_date: row.actual_dispatch_date,
          planned_payment_date: plannedPaymentDate,
          on_time: onTime,
        });
      }

      return [...groups.values()].sort((a, b) => a.date.localeCompare(b.date));
    } catch (error) {
      console.error("Error loading Payment Collection actual by date:", error);
      throw error;
    }
  }

  async getCrmKpiComplaintCountsByDate() {
    const query = `
    SELECT
      ci.complaint_id,
      ci.sale_order_id,
      ci.complaint_status,
      LOWER(BTRIM(COALESCE(ci.complaint_status, ''))) AS status,
      ci.created_at,
      ci.updated_at,
      ci.created_at::date::text AS created_date,
      ci.updated_at::date::text AS updated_date,
      CASE
        WHEN LOWER(BTRIM(COALESCE(ci.complaint_status, ''))) = 'closed'
          AND ci.created_at IS NOT NULL
          AND ci.updated_at IS NOT NULL
          AND ci.updated_at >= ci.created_at
        THEN ci.updated_at::date - ci.created_at::date
        ELSE NULL
      END AS closing_days,
      so.client_name,
      so.created_at AS order_created_at,
      so.sale_order_generation->'sale_order_details'->>'orderno' AS order_no
    FROM public.complaint_info ci
    LEFT JOIN public.sales_orders so ON so.id = ci.sale_order_id
    WHERE LOWER(BTRIM(COALESCE(so.rod_size, ''))) <> 'dross'
  AND so.dispatch_info->>'dispatch_type' IS DISTINCT FROM 'Order Cancel'
    ORDER BY ci.complaint_id;
  `;

    try {
      const { rows } = await pool.query(query);
      const groups = new Map();

      const getGroup = (date) => {
        if (!groups.has(date)) {
          groups.set(date, {
            date,
            totalComplaints: 0,
            openComplaints: 0,
            closedComplaints: 0,
            closingDaysTotal: 0,
            closingDaysCount: 0,
            details: {
              totalComplaints: [],
              openComplaints: [],
              closedComplaints: [],
            },
          });
        }

        return groups.get(date);
      };

      for (const row of rows) {
        // const closingDays = row.closing_days === null ? null : Number(row.closing_days);
        const closingDays =
          row.status === "closed"
            ? countComplaintWorkingDays(row.created_date, row.updated_date)
            : null;

        if (closingDays !== null && !Number.isFinite(closingDays)) {
          throw new Error(`Invalid complaint closing duration for complaint ${row.complaint_id}.`);
        }

        const detail = {
          complaint_id: row.complaint_id,
          sale_order_id: row.sale_order_id,
          order_no: row.order_no,
          client_name: row.client_name,
          order_created_at: row.order_created_at,
          complaint_status: row.complaint_status,
          created_at: row.created_at,
          updated_at: row.updated_at,
          closing_days: closingDays,
        };

        if (["open", "closed", "call action done"].includes(row.status)) {
          const createdGroup = getGroup(row.created_date);
          createdGroup.totalComplaints += 1;
          createdGroup.details.totalComplaints.push(detail);

          if (row.status === "open" || row.status === "call action done") {
            createdGroup.openComplaints += 1;
            createdGroup.details.openComplaints.push(detail);
          }
        }

        if (row.status === "closed" && row.updated_date) {
          const closedGroup = getGroup(row.updated_date);
          closedGroup.closedComplaints += 1;
          closedGroup.details.closedComplaints.push(detail);

          if (closingDays !== null) {
            closedGroup.closingDaysTotal += closingDays;
            closedGroup.closingDaysCount += 1;
          }
        }
      }

      return [...groups.values()]
        .map((group) => ({
          ...group,
          avgClosingDays:
            group.closingDaysCount > 0 ? group.closingDaysTotal / group.closingDaysCount : null,
        }))
        .sort((a, b) => a.date.localeCompare(b.date));
    } catch (error) {
      console.error("Error loading CRM complaint counts:", error);
      throw error;
    }
  }

  // async getCrmKpiPromises() {
  //   const query = `
  //     SELECT
  //       TO_CHAR(week_start, 'YYYY-MM-DD') AS "weekStart",
  //       metric_id AS "metricId",
  //       promised_value::DOUBLE PRECISION AS "promisedValue"
  //     FROM public.crm_kpi_promises
  //     ORDER BY week_start, metric_id;
  //   `;

  //   try {
  //     const { rows } = await pool.query(query);
  //     return rows;
  //   } catch (error) {
  //     console.error("Error loading CRM KPI promises:", error);
  //     throw error;
  //   }
  // }

  // async saveCrmKpiPromises(promises) {
  //   const allowedMetricIds = new Set([
  //     "otd",
  //     "otd_ontime",
  //     "paycoll",
  //     "paycoll_ontime",
  //     "avg_closing_days",
  //   ]);

  //   if (!Array.isArray(promises) || promises.length === 0) {
  //     throw new BadRequestError("At least one promise entry is required.");
  //   }

  //   const keys = new Set();

  //   const validatedPromises = promises.map((entry) => {
  //     if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
  //       throw new BadRequestError("Promise entry must be an object.");
  //     }

  //     const { weekStart, metricId, promisedValue } = entry;

  //     if (
  //       typeof weekStart !== "string" ||
  //       !/^\d{4}-\d{2}-\d{2}$/.test(weekStart)
  //     ) {
  //       throw new BadRequestError("A valid weekStart date is required.");
  //     }

  //     const startDate = new Date(`${weekStart}T00:00:00.000Z`);

  //     if (
  //       Number.isNaN(startDate.getTime()) ||
  //       startDate.toISOString().slice(0, 10) !== weekStart ||
  //       startDate.getUTCDay() !== 1
  //     ) {
  //       throw new BadRequestError("weekStart must be a valid Monday.");
  //     }

  //     const thursday = new Date(startDate);
  //     thursday.setUTCDate(thursday.getUTCDate() + 3);
  //     const weekMonth = `${thursday.getUTCFullYear()}-${String(
  //       thursday.getUTCMonth() + 1
  //     ).padStart(2, "0")}`;

  //     if (weekMonth < "2026-11") {
  //       throw new BadRequestError("Promises before November 2026 are unavailable.");
  //     }

  //     if (!allowedMetricIds.has(metricId)) {
  //       throw new BadRequestError(`Promises are not allowed for metric ${metricId}.`);
  //     }

  //     if (
  //       promisedValue !== null &&
  //       (typeof promisedValue !== "number" ||
  //         !Number.isFinite(promisedValue) ||
  //         promisedValue < 0)
  //     ) {
  //       throw new BadRequestError(
  //         "Promised value must be a non-negative number or null."
  //       );
  //     }

  //     const key = `${weekStart}:${metricId}`;

  //     if (keys.has(key)) {
  //       throw new BadRequestError("Duplicate week and metric promise.");
  //     }

  //     keys.add(key);
  //     return { weekStart, metricId, promisedValue };
  //   });

  //   const client = await pool.connect();

  //   try {
  //     await client.query("BEGIN");

  //     for (const promise of validatedPromises) {
  //       if (promise.promisedValue === null) {
  //         await client.query(
  //           `
  //             DELETE FROM public.crm_kpi_promises
  //             WHERE week_start = $1::date
  //               AND metric_id = $2;
  //           `,
  //           [promise.weekStart, promise.metricId]
  //         );
  //       } else {
  //         await client.query(
  //           `
  //             INSERT INTO public.crm_kpi_promises (
  //               week_start,
  //               metric_id,
  //               promised_value
  //             )
  //             VALUES ($1::date, $2, $3)
  //             ON CONFLICT (week_start, metric_id)
  //             DO UPDATE SET
  //               promised_value = EXCLUDED.promised_value,
  //               updated_at = NOW();
  //           `,
  //           [promise.weekStart, promise.metricId, promise.promisedValue]
  //         );
  //       }
  //     }

  //     const weekStarts = [
  //       ...new Set(validatedPromises.map((promise) => promise.weekStart)),
  //     ];

  //     const { rows } = await client.query(
  //       `
  //         SELECT
  //           TO_CHAR(week_start, 'YYYY-MM-DD') AS "weekStart",
  //           metric_id AS "metricId",
  //           promised_value::DOUBLE PRECISION AS "promisedValue"
  //         FROM public.crm_kpi_promises
  //         WHERE week_start = ANY($1::date[])
  //         ORDER BY week_start, metric_id;
  //       `,
  //       [weekStarts]
  //     );

  //     await client.query("COMMIT");
  //     return rows;
  //   } catch (error) {
  //     await client.query("ROLLBACK");
  //     console.error("Error saving CRM KPI promises:", error);
  //     throw error;
  //   } finally {
  //     client.release();
  //   }
  // }

  async getCrmKpiPromises() {
    //   const query = `
    //   SELECT
    //     TO_CHAR(week_start, 'DD-MM-YYYY') AS weekstart,
    //     promised_data AS "promisedData"
    //   FROM public.crm_kpi_promises
    //   ORDER BY week_start;
    // `;

    const query = `
  SELECT
    TO_CHAR(week_start, 'DD-MM-YYYY') AS weekstart,
    promised_data AS "promisedData",
    COALESCE("planNew", '{}'::jsonb) AS "planNew",
    COALESCE("actualNew", '{}'::jsonb) AS "actualNew",
    COALESCE("monthPlanNew", '{}'::jsonb) AS "monthPlanNew",
    COALESCE("monthActualNew", '{}'::jsonb) AS "monthActualNew",
    COALESCE("scoreNew", '{}'::jsonb) AS "scoreNew",
    COALESCE("monthScoreNew", '{}'::jsonb) AS "monthScoreNew"
  FROM public.crm_kpi_promises
  ORDER BY week_start;
`;

    try {
      const { rows } = await pool.query(query);
      return rows;
    } catch (error) {
      console.error("Error loading CRM KPI promises:", error);
      throw error;
    }
  }

  async saveCrmKpiPromises(promises) {
    const metricIds = [
      "otd",
      "otd_ontime",
      "delclient",
      "delfactory",
      "paycoll",
      "paycoll_ontime",
      "total_crm_complaints",
      "open_complaints",
      "closed_complaints",
      "avg_closing_days",
      "matret",
      "qty_replaced",
    ];
    const allowedMetricIds = new Set(metricIds);

    if (!Array.isArray(promises) || promises.length === 0) {
      throw new BadRequestError("At least one week of promises is required.");
    }

    const seenWeekStarts = new Set();

    const records = promises.map((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        throw new BadRequestError("Each promise entry must be an object.");
      }

      const { weekStart, promisedData } = entry;

      if (typeof weekStart !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(weekStart)) {
        throw new BadRequestError("weekStart must use YYYY-MM-DD format.");
      }

      const parsedDate = new Date(`${weekStart}T00:00:00.000Z`);

      if (
        Number.isNaN(parsedDate.getTime()) ||
        parsedDate.toISOString().slice(0, 10) !== weekStart
      ) {
        throw new BadRequestError("weekStart must be a valid date.");
      }

      if (seenWeekStarts.has(weekStart)) {
        throw new BadRequestError("Duplicate weekStart in the request.");
      }
      seenWeekStarts.add(weekStart);

      if (!promisedData || typeof promisedData !== "object" || Array.isArray(promisedData)) {
        throw new BadRequestError("promisedData must be an object.");
      }

      for (const metricId of metricIds) {
        if (!Object.prototype.hasOwnProperty.call(promisedData, metricId)) {
          throw new BadRequestError(`Missing promisedData key: ${metricId}.`);
        }

        const value = promisedData[metricId];
        if (value !== null && (typeof value !== "number" || !Number.isFinite(value))) {
          throw new BadRequestError(`Promise for ${metricId} must be a number or null.`);
        }
      }

      for (const metricId of Object.keys(promisedData)) {
        if (!allowedMetricIds.has(metricId)) {
          throw new BadRequestError(`Unknown metric: ${metricId}.`);
        }
      }

      return { weekStart, promisedData };
    });

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      for (const record of records) {
        await client.query(
          `
          INSERT INTO public.crm_kpi_promises AS current_week (
            week_start,
            promised_data
          )
          VALUES ($1::date, $2::jsonb)
          ON CONFLICT (week_start)
          DO UPDATE SET
            promised_data = current_week.promised_data || EXCLUDED.promised_data,
            updated_at = NOW();
        `,
          [record.weekStart, JSON.stringify(record.promisedData)]
        );
      }

      const weekStarts = records.map((record) => record.weekStart);
      const { rows } = await client.query(
        `
        SELECT
          TO_CHAR(week_start, 'DD-MM-YYYY') AS weekstart,
          promised_data AS "promisedData"
        FROM public.crm_kpi_promises
        WHERE week_start = ANY($1::date[])
        ORDER BY week_start;
      `,
        [weekStarts]
      );

      await client.query("COMMIT");
      return rows;
    } catch (error) {
      await client.query("ROLLBACK");
      console.error("Error saving CRM KPI promises:", error);
      throw error;
    } finally {
      client.release();
    }
  }

  async saveCrmKpiManualValues(values) {
    const metricIds = new Set([
      "otd",
      "otd_ontime",
      "delclient",
      "delfactory",
      "paycoll",
      "paycoll_ontime",
      "total_crm_complaints",
      "open_complaints",
      "closed_complaints",
      "avg_closing_days",
      "matret",
      "qty_replaced",
    ]);

    if (!Array.isArray(values) || values.length === 0) {
      throw new BadRequestError("At least one KPI update is required.");
    }

    for (const entry of values) {
      if (!entry || typeof entry.weekStart !== "string") {
        throw new BadRequestError("Each update needs a weekStart.");
      }

      for (const field of ["planNew", "actualNew", "scoreNew"]) {
        const fieldValues = entry[field] || {};

        if (typeof fieldValues !== "object" || Array.isArray(fieldValues)) {
          throw new BadRequestError(`${field} must be an object.`);
        }

        for (const [metricId, value] of Object.entries(fieldValues)) {
          if (!metricIds.has(metricId)) {
            throw new BadRequestError(`Unknown KPI metric: ${metricId}.`);
          }

          if (value !== null && (typeof value !== "number" || !Number.isFinite(value))) {
            throw new BadRequestError(`${field}.${metricId} must be a number or null.`);
          }
        }
      }
    }

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      for (const entry of values) {
        await client.query(
          `
          INSERT INTO public.crm_kpi_promises AS existing (
            week_start,
            promised_data,
            "planNew",
            "actualNew",
            "scoreNew"
          )
          VALUES (
            $1::date,
            '{}'::jsonb,
            $2::jsonb,
            $3::jsonb,
            $4::jsonb
          )
          ON CONFLICT (week_start)
          DO UPDATE SET
            "planNew" =
              COALESCE(existing."planNew", '{}'::jsonb)
              || EXCLUDED."planNew",
            "actualNew" =
              COALESCE(existing."actualNew", '{}'::jsonb)
              || EXCLUDED."actualNew",
            "scoreNew" =
              COALESCE(existing."scoreNew", '{}'::jsonb)
              || EXCLUDED."scoreNew",
            updated_at = NOW();
        `,
          [
            entry.weekStart,
            JSON.stringify(entry.planNew || {}),
            JSON.stringify(entry.actualNew || {}),
            JSON.stringify(entry.scoreNew || {}),
          ]
        );
      }

      await client.query("COMMIT");

      return { saved: values.length };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async saveCrmKpiMonthlyValues(values) {
    const metricIds = new Set([
      "otd",
      "otd_ontime",
      "delclient",
      "delfactory",
      "paycoll",
      "paycoll_ontime",
      "total_crm_complaints",
      "open_complaints",
      "closed_complaints",
      "avg_closing_days",
      "matret",
      "qty_replaced",
    ]);

    if (!Array.isArray(values) || values.length !== 1) {
      throw new BadRequestError("Exactly one monthly KPI update is required.");
    }

    const entry = values[0];
    const { monthStart } = entry || {};

    if (
      typeof monthStart !== "string" ||
      !/^\d{4}-\d{2}-01$/.test(monthStart) ||
      Number(monthStart.slice(5, 7)) < 1 ||
      Number(monthStart.slice(5, 7)) > 12
    ) {
      throw new BadRequestError("monthStart must be the first day of a valid month.");
    }

    for (const field of ["monthPlanNew", "monthActualNew", "monthScoreNew"]) {
      const fieldValues = entry[field];

      if (!fieldValues || typeof fieldValues !== "object" || Array.isArray(fieldValues)) {
        throw new BadRequestError(`${field} must be an object.`);
      }

      for (const [metricId, value] of Object.entries(fieldValues)) {
        if (!metricIds.has(metricId)) {
          throw new BadRequestError(`Unknown KPI metric: ${metricId}.`);
        }

        if (value !== null && (typeof value !== "number" || !Number.isFinite(value))) {
          throw new BadRequestError(`${field}.${metricId} must be a number or null.`);
        }
      }
    }

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      await client.query(
        `
      INSERT INTO public.crm_kpi_promises AS existing (
        week_start,
        promised_data,
        "planNew",
        "actualNew",
        "monthPlanNew",
        "monthActualNew",
        "monthScoreNew"
      )
      VALUES (
        $1::date,
        '{}'::jsonb,
        '{}'::jsonb,
        '{}'::jsonb,
        $2::jsonb,
        $3::jsonb,
        $4::jsonb
      )
      ON CONFLICT (week_start)
      DO UPDATE SET
        "monthPlanNew" =
          COALESCE(existing."monthPlanNew", '{}'::jsonb)
          || EXCLUDED."monthPlanNew",
        "monthActualNew" =
          COALESCE(existing."monthActualNew", '{}'::jsonb)
          || EXCLUDED."monthActualNew",
        "monthScoreNew" =
          COALESCE(existing."monthScoreNew", '{}'::jsonb)
          || EXCLUDED."monthScoreNew",
        updated_at = NOW();
      `,
        [
          monthStart,
          JSON.stringify(entry.monthPlanNew),
          JSON.stringify(entry.monthActualNew),
          JSON.stringify(entry.monthScoreNew),
        ]
      );

      await client.query("COMMIT");
      return { saved: 1 };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async getDaywiseSaleData({ fromDate, toDate }) {
    try {
      const { rows } = await pool.query(
        `${ALL_ORDERS_CTE}
       SELECT
         TO_CHAR(order_date, 'YYYY-MM-DD') AS date,
         COUNT(*) AS total_order_count,
         SUM(total_qty) AS total_quantity_mt,
         ROUND(SUM(total_amount) / NULLIF(SUM(total_qty), 0), 2) AS average_rate
       FROM all_orders
       WHERE order_date BETWEEN $1::date AND $2::date
       GROUP BY order_date
       ORDER BY order_date DESC;`,
        [fromDate, toDate, HISTORICAL_JSON]
      );
      return rows;
    } catch (error) {
      console.error("Error loading daywise sale data:", error);
      throw error;
    }
  }

  async getSalesPersonPerformanceData({ fromDate, toDate }) {
    try {
      const { rows } = await pool.query(
        `${ALL_ORDERS_CTE}
       SELECT
         sales_person_name,
         COUNT(*) AS total_order_count,
         SUM(total_qty) AS total_quantity_mt,
         ROUND(SUM(total_amount) / NULLIF(SUM(total_qty), 0), 2) AS average_rate
       FROM all_orders
       WHERE order_date BETWEEN $1::date AND $2::date
       GROUP BY sales_person_name
       ORDER BY total_order_count DESC;`,
        [fromDate, toDate, HISTORICAL_JSON]
      );
      return rows;
    } catch (error) {
      console.error("Error loading sales person performance data:", error);
      throw error;
    }
  }

  async getAverageSaleRate({ fromDate, toDate }) {
    try {
      const { rows } = await pool.query(
        `${ALL_ORDERS_CTE}
       SELECT
         COUNT(*) AS total_order_count,
         SUM(total_qty) AS total_quantity_mt,
         ROUND(SUM(total_amount) / NULLIF(SUM(total_qty), 0), 2) AS average_rate
       FROM all_orders
       WHERE ($1::date IS NULL OR order_date >= $1::date)
         AND ($2::date IS NULL OR order_date <= $2::date);`,
        [fromDate || null, toDate || null, HISTORICAL_JSON]
      );
      return rows[0];
    } catch (error) {
      console.error("Error loading average sale rate:", error);
      throw error;
    }
  }

  async getClientWeeklySales({ weekStart }) {
    try {
      const { rows } = await pool.query(
        `WITH child_totals AS (
         SELECT
           NULLIF(dispatch_info->>'partial_dispatch_from', '')::int AS parent_id,
           SUM(quantity_mt) AS child_qty
         FROM sales_orders
         WHERE dispatch_info->>'partial_dispatch' = 'true'
         GROUP BY 1
       ),
       parent_orders AS (
         SELECT
           so.client_name,
           (so.created_at AT TIME ZONE 'Asia/Kolkata')::date AS order_date,
           so.quantity_mt + COALESCE(ct.child_qty, 0)        AS total_qty
         FROM sales_orders so
         LEFT JOIN child_totals ct ON ct.parent_id = so.id
         WHERE COALESCE(so.dispatch_info->>'partial_dispatch', 'false') <> 'true'
       ),
       week_range AS (
         -- Monday of the week containing the given date (defaults to current week, IST)
         SELECT
           d - (EXTRACT(ISODOW FROM d)::int - 1) AS week_start,
           d - (EXTRACT(ISODOW FROM d)::int - 1) + 6 AS week_end
         FROM (
           SELECT COALESCE($1::date, (NOW() AT TIME ZONE 'Asia/Kolkata')::date) AS d
         ) x
       )
       SELECT
         po.client_name,
         TO_CHAR(MAX(po.order_date), 'YYYY-MM-DD') AS last_order_date,
         COALESCE(
           SUM(po.total_qty) FILTER (
             WHERE po.order_date BETWEEN wr.week_start AND wr.week_end
           ), 0
         ) AS week_total_quantity_mt,
         TO_CHAR(wr.week_start, 'YYYY-MM-DD') AS week_start,
         TO_CHAR(wr.week_end,   'YYYY-MM-DD') AS week_end
       FROM parent_orders po
       CROSS JOIN week_range wr
       GROUP BY po.client_name, wr.week_start, wr.week_end
       ORDER BY week_total_quantity_mt DESC, MAX(po.order_date) DESC;`,
        [weekStart || null]
      );

      return rows;
    } catch (error) {
      console.error("Error loading client weekly sales:", error);
      throw error;
    }
  }

  async getCrmKpiWeekFreezes() {
    const { rows } = await pool.query(`
    SELECT
      TO_CHAR(week_start, 'YYYY-MM-DD') AS "weekStart",
      snapshot
    FROM public.crm_kpi_promises
    WHERE snapshot IS NOT NULL
    ORDER BY week_start;
  `);

    return rows;
  }

  async freezeCrmKpiWeeks(weeks, frozenBy) {
    if (!Array.isArray(weeks) || weeks.length === 0) {
      throw new BadRequestError("At least one completed week is required.");
    }

    if (frozenBy !== null && frozenBy !== undefined && !Number.isInteger(Number(frozenBy))) {
      throw new BadRequestError("Invalid user ID.");
    }

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const { rows: currentWeekRows } = await client.query(`
      SELECT TO_CHAR(
        DATE_TRUNC('week', NOW() AT TIME ZONE 'Asia/Kolkata')::date,
        'YYYY-MM-DD'
      ) AS "currentWeekStart";
    `);

      const currentWeekStart = currentWeekRows[0].currentWeekStart;
      const seen = new Set();

      const records = weeks.map((entry) => {
        if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
          throw new BadRequestError("Each week must be an object.");
        }

        const { weekStart, weekEnd, snapshot } = entry;

        if (typeof weekStart !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(weekStart)) {
          throw new BadRequestError("weekStart must use YYYY-MM-DD.");
        }

        const start = new Date(`${weekStart}T00:00:00.000Z`);

        if (
          Number.isNaN(start.getTime()) ||
          start.toISOString().slice(0, 10) !== weekStart ||
          start.getUTCDay() !== 1
        ) {
          throw new BadRequestError("weekStart must be a valid Monday.");
        }

        const expectedEnd = new Date(start);
        expectedEnd.setUTCDate(expectedEnd.getUTCDate() + 6);

        if (typeof weekEnd !== "string" || expectedEnd.toISOString().slice(0, 10) !== weekEnd) {
          throw new BadRequestError("weekEnd must be Sunday, six days after weekStart.");
        }

        if (weekStart >= currentWeekStart) {
          throw new BadRequestError("Only completed weeks can be frozen.");
        }

        if (seen.has(weekStart)) {
          throw new BadRequestError("Duplicate weekStart.");
        }
        seen.add(weekStart);

        if (
          !snapshot ||
          typeof snapshot !== "object" ||
          Array.isArray(snapshot) ||
          snapshot.weekStart !== weekStart ||
          snapshot.weekEnd !== weekEnd ||
          !snapshot.week ||
          !snapshot.metrics ||
          !snapshot.promisedData
        ) {
          throw new BadRequestError("Invalid KPI snapshot.");
        }

        return { weekStart, snapshot };
      });

      for (const record of records) {
        await client.query(
          `
    INSERT INTO public.crm_kpi_promises AS existing
      (week_start, promised_data, snapshot, frozen_by, frozen_at)
    VALUES ($1::date, '{}'::jsonb, $2::jsonb, $3, NOW())
    ON CONFLICT (week_start)
    DO UPDATE SET
      snapshot = EXCLUDED.snapshot,
      frozen_by = EXCLUDED.frozen_by,
      frozen_at = EXCLUDED.frozen_at
    WHERE existing.snapshot IS NULL;
  `,
          [
            record.weekStart,
            JSON.stringify(record.snapshot),
            frozenBy == null ? null : Number(frozenBy),
          ]
        );
      }

      const weekStarts = records.map((record) => record.weekStart);

      const { rows } = await client.query(
        `
        SELECT
          TO_CHAR(week_start, 'YYYY-MM-DD') AS "weekStart",
          snapshot
        FROM public.crm_kpi_promises
        WHERE week_start = ANY($1::date[])
        ORDER BY week_start;
      `,
        [weekStarts]
      );

      await client.query("COMMIT");
      return rows;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async defreezeCrmKpiWeeks(weekStarts) {
    if (!Array.isArray(weekStarts) || weekStarts.length === 0) {
      throw new BadRequestError("At least one weekStart is required.");
    }

    for (const weekStart of weekStarts) {
      if (typeof weekStart !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(weekStart)) {
        throw new BadRequestError("weekStart must use YYYY-MM-DD.");
      }

      const start = new Date(`${weekStart}T00:00:00.000Z`);

      if (
        Number.isNaN(start.getTime()) ||
        start.toISOString().slice(0, 10) !== weekStart ||
        start.getUTCDay() !== 1
      ) {
        throw new BadRequestError("Every weekStart must be a valid Monday.");
      }
    }

    const { rows } = await pool.query(
      `
    UPDATE public.crm_kpi_promises
    SET snapshot = NULL,
        frozen_by = NULL,
        frozen_at = NULL
    WHERE week_start = ANY($1::date[])
      AND snapshot IS NOT NULL
      AND week_start <
        DATE_TRUNC('week', NOW() AT TIME ZONE 'Asia/Kolkata')::date
    RETURNING TO_CHAR(week_start, 'YYYY-MM-DD') AS "weekStart";
  `,
      [weekStarts]
    );

    return rows;
  }

  // async getCrmKpiComplaintCountsByDate() {
  //   const query = `
  //     SELECT
  //       ci.complaint_id,
  //       ci.sale_order_id,
  //       ci.complaint_status,
  //       LOWER(BTRIM(COALESCE(ci.complaint_status, ''))) AS status,
  //       ci.created_at,
  //       ci.updated_at,
  //       ci.created_at::date::text AS created_date,
  //       ci.updated_at::date::text AS updated_date,
  //       so.client_name,
  //       so.created_at AS order_created_at,
  //       so.sale_order_generation->'sale_order_details'->>'orderno' AS order_no
  //     FROM public.complaint_info ci
  //     LEFT JOIN public.sales_orders so ON so.id = ci.sale_order_id
  //     ORDER BY ci.complaint_id;
  //   `;

  //   try {
  //     const { rows } = await pool.query(query);
  //     const groups = new Map();

  //     const getGroup = (date) => {
  //       if (!groups.has(date)) {
  //         groups.set(date, {
  //           date,
  //           totalComplaints: 0,
  //           openComplaints: 0,
  //           closedComplaints: 0,
  //           details: {
  //             totalComplaints: [],
  //             openComplaints: [],
  //             closedComplaints: [],
  //           },
  //         });
  //       }

  //       return groups.get(date);
  //     };

  //     for (const row of rows) {
  //       const detail = {
  //         complaint_id: row.complaint_id,
  //         sale_order_id: row.sale_order_id,
  //         order_no: row.order_no,
  //         client_name: row.client_name,
  //         order_created_at: row.order_created_at,
  //         complaint_status: row.complaint_status,
  //         created_at: row.created_at,
  //         updated_at: row.updated_at,
  //       };

  //       if (["open", "closed", "call action done"].includes(row.status)) {
  //         const createdGroup = getGroup(row.created_date);
  //         createdGroup.totalComplaints += 1;
  //         createdGroup.details.totalComplaints.push(detail);

  //         if (row.status === "open" || row.status === "call action done") {
  //           createdGroup.openComplaints += 1;
  //           createdGroup.details.openComplaints.push(detail);
  //         }
  //       }

  //       if (row.status === "closed" && row.updated_date) {
  //         const closedGroup = getGroup(row.updated_date);
  //         closedGroup.closedComplaints += 1;
  //         closedGroup.details.closedComplaints.push(detail);
  //       }
  //     }

  //     return [...groups.values()].sort((a, b) => a.date.localeCompare(b.date));
  //   } catch (error) {
  //     console.error("Error loading CRM complaint counts by date:", error);
  //     throw error;
  //   }
  // }

  async getCallComplaintData(userId) {
    try {
      const query = `
        SELECT 
            ci.*,
            so.client_name,
            so.delivery_and_weight->>'quality_confirmation_status' AS complaint_tat_informatoin,
            so.quantity_mt,
            so.invoice_and_dispatch->'invoices' AS invoices
        FROM 
            public.complaint_info ci
        LEFT JOIN 
            public.sales_orders so ON ci.sale_order_id = so.id
        ORDER BY 
            ci.created_at DESC
      `;
      const { rows } = await pool.query(query, []);
      return rows;
    } catch (error) {
      console.error("error in getting call complaint data: ", error);
      throw error;
    }
  }

  async getCrmPendingTasks() {
    try {
      const query = `
        SELECT
          so.id AS order_id,
          so.client_name,
          so.sale_order_generation->'sale_order_details'->>'orderno' AS order_no,
          task.task_name,
          task.complaint_id,
          task.complaint_status
        FROM public.sales_orders so
        CROSS JOIN LATERAL (
          SELECT 'Assign to Vehicle Executive'::text AS task_name, NULL::integer AS complaint_id, NULL::text AS complaint_status
          WHERE so.sale_order_generation->>'sent_for_so' = 'true'
            AND so.vehicle_arrangement->>'assigned_to_vehicle_executive' IS DISTINCT FROM 'true'

          UNION ALL

          SELECT 'Intimation & Thank You', NULL::integer, NULL::text
          WHERE NULLIF(BTRIM(so.invoice_and_dispatch->>'invoice_completed_at'), '') IS NOT NULL
            AND NULLIF(BTRIM(so.intimation_thankyou->>'completed_at'), '') IS NULL

          UNION ALL

          SELECT 'Upload Receiving Proof', NULL::integer, NULL::text
          WHERE NULLIF(BTRIM(so.invoice_and_dispatch->>'invoice_completed_at'), '') IS NOT NULL
            AND NULLIF(BTRIM(so.receiving_details->>'completion_timestamp'), '') IS NULL

          UNION ALL

          SELECT 'Mark Delivery & Weight', NULL::integer, NULL::text
          WHERE (
              NULLIF(BTRIM(so.invoice_and_dispatch->>'actual_dispatch_date'), '') IS NOT NULL
              OR NULLIF(BTRIM(so.invoice_and_dispatch->>'invoice_completed_at'), '') IS NOT NULL
            )
            AND NULLIF(BTRIM(so.delivery_and_weight->>'actual_delivery_timestamp'), '') IS NULL
            AND NULLIF(BTRIM(so.delivery_and_weight->>'actual_delivery_date'), '') IS NULL
            AND COALESCE(NULLIF(BTRIM(so.delivery_and_weight->>'delivery_status'), ''), '') <> 'Delivered'

          UNION ALL

          SELECT 'Quality Confirmation', NULL::integer, NULL::text
          WHERE so.delivery_and_weight->>'delivery_status' = 'Delivered'
            AND (
              so.delivery_and_weight->>'quality_confirmation_status' IS NULL
              OR so.delivery_and_weight->>'quality_confirmation_status'
                NOT IN ('Yes', 'No within TAT', 'NO without TAT')
            )
        ) AS task
        WHERE so.sale_order_generation->>'sent_for_so' = 'true'
          AND NULLIF(BTRIM(so.sale_order_generation->>'so_order_completed_at'), '') IS NOT NULL
          AND so.dispatch_info->>'dispatch_type' IS DISTINCT FROM 'Order Cancel'

        UNION ALL

        SELECT
          so.id AS order_id,
          so.client_name,
          so.sale_order_generation->'sale_order_details'->>'orderno' AS order_no,
          'Close Complaint'::text AS task_name,
          ci.complaint_id,
          ci.complaint_status
        FROM public.complaint_info ci
        JOIN public.sales_orders so ON so.id = ci.sale_order_id
        WHERE LOWER(BTRIM(COALESCE(ci.complaint_status, ''))) <> 'closed'

        ORDER BY order_id DESC, task_name ASC;
      `;
      const { rows } = await pool.query(query, []);
      return rows;
    } catch (error) {
      console.error("Error in getting CRM pending tasks: ", error);
      throw error;
    }
  }

  async updatePlantVisitInformation(id, userId, body) {
    try {
      const { plant_visit_done_at, documents, solution, person_met_at_site, quantity_replaced } =
        body;

      // Dynamically build the payload so we only update provided fields
      const visitActionPayload = {};

      if (plant_visit_done_at !== undefined) {
        visitActionPayload.plant_visit_done_at = plant_visit_done_at;
      }
      if (documents !== undefined) {
        // Ensure documents is stored as an array
        visitActionPayload.documents = Array.isArray(documents) ? documents : [];
      }
      if (solution !== undefined) {
        visitActionPayload.solution = solution;
      }
      if (person_met_at_site !== undefined) {
        visitActionPayload.person_met_at_site = person_met_at_site;
      }
      if (quantity_replaced !== undefined) {
        // Ensure it is stored as a float
        visitActionPayload.quantity_replaced = parseFloat(quantity_replaced);
      }

      // Prevent database call if the payload is completely empty
      if (Object.keys(visitActionPayload).length === 0) {
        throw new Error("No valid plant visit fields provided for update.");
      }

      // const query = `
      //   UPDATE public.complaint_info
      //   SET visit_action_related = COALESCE(visit_action_related, '{}'::jsonb) || $2::jsonb,
      //       updated_at = now(),
      //       updated_by = $1
      //   WHERE complaint_id = $3
      //   RETURNING *;
      // `;
      const query = `
        UPDATE public.complaint_info
        SET visit_action_related = COALESCE(visit_action_related, '{}'::jsonb) 
            || $2::jsonb 
            || jsonb_build_object(
                'created_at', COALESCE((visit_action_related->>'created_at')::timestamptz, now()),
                'updated_at', now()
              ),
            updated_at = now(),
            updated_by = $1
        WHERE complaint_id = $3
        RETURNING *;
      `;

      const values = [
        userId,
        JSON.stringify(visitActionPayload),
        id, // Assuming 'id' passed to the function is the complaint_id
      ];

      const { rows } = await pool.query(query, values);

      return rows.length ? rows[0] : null;
    } catch (error) {
      console.error("Error in updating plant visit information: ", error);
      throw error;
    }
  }

  async updateComplaintClosureInformation(complaint_id, userId) {
    try {
      const query = `
        UPDATE public.complaint_info
        SET complaint_status = 'Closed',
            updated_at = now(),
            updated_by = $1
        WHERE complaint_id = $2
        RETURNING *;
      `;

      const values = [userId, complaint_id];

      const { rows } = await pool.query(query, values);

      return rows.length ? rows[0] : null;
    } catch (error) {
      console.error("Error in updating complaint closure information: ", error);
      throw error;
    }
  }

  async getCnDnIssueData(userId) {
    try {
      const query = `
        SELECT * FROM public.sales_orders
        WHERE delivery_and_weight IS NOT NULL
          AND (delivery_and_weight->>'settlement' = 'CN Issue' or delivery_and_weight->>'settlement' = 'DN Issue')
          AND delivery_and_weight->>'cn_or_dn_issue_timestamp' IS NULL
        ORDER BY id DESC
      `;
      const { rows } = await pool.query(query, []);
      return rows;
    } catch (error) {
      console.error("Error in getting cn/dn issue data: ", error);
      throw error;
    }
  }

  async getCnDnWorkHistory(userId, page = 1, requestedPageSize = 25, search = "") {
    try {
      const requestedPage = Number(page);
      const safePage = Number.isInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
      const parsedPageSize = Number(requestedPageSize);
      const pageSize =
        Number.isInteger(parsedPageSize) && parsedPageSize >= 10 && parsedPageSize <= 100
          ? parsedPageSize
          : 25;
      const offset = (safePage - 1) * pageSize;
      const searchTerm = String(search).trim();
      const searchPattern = `%${searchTerm}%`;
      const searchClause = searchTerm
        ? ` AND (
            client_name ILIKE $1
            OR sales_person_name ILIKE $1
            OR id::text ILIKE $1
            OR delivery_and_weight->>'settlement' ILIKE $1
          )`
        : "";
      const filterValues = searchTerm ? [searchPattern] : [];
      const limitParameter = filterValues.length + 1;
      const query = `
        SELECT * FROM public.sales_orders
        WHERE delivery_and_weight->>'cn_or_dn_issue_timestamp' IS NOT NULL
          ${searchClause}
        ORDER BY id DESC
        LIMIT $${limitParameter} OFFSET $${limitParameter + 1}
      `;
      const countQuery = `
        SELECT COUNT(*) AS total_items
        FROM public.sales_orders
        WHERE delivery_and_weight->>'cn_or_dn_issue_timestamp' IS NOT NULL
          ${searchClause}
      `;
      const [countResult, ordersResult] = await Promise.all([
        pool.query(countQuery, filterValues),
        pool.query(query, [...filterValues, pageSize, offset]),
      ]);
      const totalItems = Number(countResult.rows[0]?.total_items || 0);
      return {
        orders: ordersResult.rows,
        pagination: {
          page: safePage,
          pageSize,
          totalItems,
          totalPages: Math.ceil(totalItems / pageSize),
        },
      };
    } catch (error) {
      console.error("Error in getting cn/dn work history: ", error);
      throw error;
    }
  }

  async getInterestNoteIssueData(userId) {
    try {
      const query = `
        SELECT *
        FROM public.sales_orders
        WHERE payment_status->>'is_interest_note_issue' = 'true'
          AND (
            payment_status->>'collect_interest_from_client' IS NULL
            OR payment_status->>'collect_interest_from_client' = 'true'
          )
        ORDER BY id DESC;
      `;
      const { rows } = await pool.query(query, []);
      return rows;
    } catch (error) {
      console.error("Error in getting interest note issue data: ", error);
      throw error;
    }
  }

  async getInterestNoteIssueWorkHistory(userId, page = 1, requestedPageSize = 25, search = "") {
    try {
      // AND (
      //       payment_status->>'collect_interest_from_client' IS NULL
      //       OR payment_status->>'collect_interest_from_client' = 'true'
      //     )
      const requestedPage = Number(page);
      const safePage = Number.isInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
      const parsedPageSize = Number(requestedPageSize);
      const pageSize =
        Number.isInteger(parsedPageSize) && parsedPageSize >= 10 && parsedPageSize <= 100
          ? parsedPageSize
          : 25;
      const offset = (safePage - 1) * pageSize;
      const searchTerm = String(search).trim();
      const searchPattern = `%${searchTerm}%`;
      const searchClause = searchTerm
        ? ` AND (
            client_name ILIKE $1
            OR sales_person_name ILIKE $1
            OR id::text ILIKE $1
            OR delivery_and_weight->>'settlement' ILIKE $1
          )`
        : "";
      const filterValues = searchTerm ? [searchPattern] : [];
      const limitParameter = filterValues.length + 1;
      const query = `
        SELECT * FROM public.sales_orders
        WHERE payment_status->>'interest_note_issued_on_timestamp' IS NOT NULL AND (
            payment_status->>'collect_interest_from_client' IS NULL
            OR payment_status->>'collect_interest_from_client' = 'true'
          )
          ${searchClause}
        ORDER BY id DESC
        LIMIT $${limitParameter} OFFSET $${limitParameter + 1}
      `;
      const countQuery = `
        SELECT COUNT(*) AS total_items
        FROM public.sales_orders
        WHERE payment_status->>'interest_note_issued_on_timestamp' IS NOT NULL AND (
            payment_status->>'collect_interest_from_client' IS NULL
            OR payment_status->>'collect_interest_from_client' = 'true'
          )
          ${searchClause}
      `;
      const [countResult, ordersResult] = await Promise.all([
        pool.query(countQuery, filterValues),
        pool.query(query, [...filterValues, pageSize, offset]),
      ]);
      const totalItems = Number(countResult.rows[0]?.total_items || 0);
      return {
        orders: ordersResult.rows,
        pagination: {
          page: safePage,
          pageSize,
          totalItems,
          totalPages: Math.ceil(totalItems / pageSize),
        },
      };
    } catch (error) {
      console.error("Error in getting interest note issue work history: ", error);
      throw error;
    }
  }

  async getUncollectedInterestNoteData() {
    try {
      const query = `
        SELECT 
          id,
          client_name,
          sale_order_generation->'sale_order_details'->>'orderno' AS order_no,
          payment_status->'interest_note_details_from_tally'->>'original_invoice_number' AS invoice_no,
          (payment_status->'interest_note_details_from_tally'->>'calculated_interest_amount')::NUMERIC AS total_interest_amount,
          payment_status->>'interest_note_issued_on_timestamp' AS interest_note_issued_on_timestamp,
          payment_status->'interest_note_details_from_tally'->>'bill_date' AS bill_date,
          payment_status->'interest_note_details_from_tally'->>'payment_cleared_date' AS payment_cleared_date
        FROM public.sales_orders
        WHERE payment_status->>'interest_note_issued_on_timestamp' IS NOT NULL
          AND payment_status->>'interest_note_collected_on_timestamp' IS NULL
          AND (
            payment_status->>'collect_interest_from_client' IS NULL
            OR payment_status->>'collect_interest_from_client' = 'true'
          )
        ORDER BY id DESC;
      `;

      const { rows } = await pool.query(query, []);
      return rows;
    } catch (error) {
      console.error("Error in getting uncollected interest note data: ", error);
      throw error;
    }
  }

  async getCollectedInterestNoteData(page = 1, requestedPageSize = 25, search = "") {
    try {
      const requestedPage = Number(page);
      const safePage = Number.isInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
      const parsedPageSize = Number(requestedPageSize);
      const pageSize =
        Number.isInteger(parsedPageSize) && parsedPageSize >= 10 && parsedPageSize <= 100
          ? parsedPageSize
          : 25;
      const offset = (safePage - 1) * pageSize;
      const searchTerm = String(search).trim();
      const searchPattern = `%${searchTerm}%`;
      const searchClause = searchTerm
        ? `AND (
            client_name ILIKE $1
            OR sale_order_generation->'sale_order_details'->>'orderno' ILIKE $1
            OR payment_status->'interest_note_details_from_tally'->>'original_invoice_number' ILIKE $1
            OR id::text ILIKE $1
          )`
        : "";
      const filterValues = searchTerm ? [searchPattern] : [];
      const limitParameter = filterValues.length + 1;
      const whereClause = `
        WHERE payment_status->>'interest_note_issued_on_timestamp' IS NOT NULL
          AND payment_status->>'interest_note_collected_on_timestamp' IS NOT NULL
          AND (
            payment_status->>'collect_interest_from_client' IS NULL
            OR payment_status->>'collect_interest_from_client' = 'true'
          )
          ${searchClause}
      `;
      const query = `
        SELECT
          id,
          client_name,
          sale_order_generation->'sale_order_details'->>'orderno' AS order_no,
          payment_status->'interest_note_details_from_tally'->>'original_invoice_number' AS invoice_no,
          (payment_status->'interest_note_details_from_tally'->>'calculated_interest_amount')::NUMERIC AS total_interest_amount,
          payment_status->>'interest_note_issued_on_timestamp' AS interest_note_issued_on_timestamp,
          payment_status->>'interest_note_collected_on_timestamp' AS interest_note_collected_on_timestamp,
          payment_status->'interest_note_details_from_tally'->>'bill_date' AS bill_date,
          payment_status->'interest_note_details_from_tally'->>'payment_cleared_date' AS payment_cleared_date
        FROM public.sales_orders
        ${whereClause}
        ORDER BY payment_status->>'interest_note_collected_on_timestamp' DESC, id DESC
        LIMIT $${limitParameter} OFFSET $${limitParameter + 1};
      `;

      const summaryQuery = `
        SELECT
          COUNT(*) AS total_items,
          COALESCE(
            SUM((payment_status->'interest_note_details_from_tally'->>'calculated_interest_amount')::NUMERIC),
            0
          ) AS total_interest_amount
        FROM public.sales_orders
        ${whereClause};
      `;
      const [summaryResult, ordersResult] = await Promise.all([
        pool.query(summaryQuery, filterValues),
        pool.query(query, [...filterValues, pageSize, offset]),
      ]);
      const totalItems = Number(summaryResult.rows[0]?.total_items || 0);

      return {
        orders: ordersResult.rows,
        totalInterestAmount: Number(summaryResult.rows[0]?.total_interest_amount || 0),
        pagination: {
          page: safePage,
          pageSize,
          totalItems,
          totalPages: Math.ceil(totalItems / pageSize),
        },
      };
    } catch (error) {
      console.error("Error in getting collected interest note data: ", error);
      throw error;
    }
  }

  async getAdminDashboardCardsData(userId, isDrossOrder = false) {
    try {
      const query = `
          SELECT
              -- Pending Metrics
              COUNT(*) FILTER (
                  WHERE
                      dispatch_info->>'dispatch_type'
                          IS DISTINCT FROM 'Dispatched'
                      AND dispatch_info->>'dispatch_type'
                          IS DISTINCT FROM 'Order Cancel'
                      AND NOT EXISTS (
                          SELECT 1
                          FROM jsonb_array_elements(
                              CASE
                                  WHEN jsonb_typeof(dispatch_info->'history') = 'array'
                                  THEN dispatch_info->'history'
                                  ELSE '[]'::jsonb
                              END
                          ) AS h
                          WHERE h->>'dispatch_type' = 'Dispatched'
                      )
              ) AS total_pending_orders,

              COALESCE(SUM(quantity_mt) FILTER (
                  WHERE
                      dispatch_info->>'dispatch_type'
                          IS DISTINCT FROM 'Dispatched'
                      AND dispatch_info->>'dispatch_type'
                          IS DISTINCT FROM 'Order Cancel'
                      AND NOT EXISTS (
                          SELECT 1
                          FROM jsonb_array_elements(
                              CASE
                                  WHEN jsonb_typeof(dispatch_info->'history') = 'array'
                                  THEN dispatch_info->'history'
                                  ELSE '[]'::jsonb
                              END
                          ) AS h
                          WHERE h->>'dispatch_type' = 'Dispatched'
                      )
              ), 0) AS total_pending_quantity_mt,

              -- Delivered Metrics
              COUNT(*) FILTER (
                  WHERE delivery_and_weight->>'delivery_status' = 'Delivered'
              ) AS total_delivered_orders,

              COALESCE(SUM(quantity_mt) FILTER (
                  WHERE delivery_and_weight->>'delivery_status' = 'Delivered'
              ), 0) AS total_delivered_quantity_mt

          FROM public.sales_orders
          WHERE credit_limit_info->>'credit_limit_request_approval_status'
                IS DISTINCT FROM 'false'
            AND (LOWER(BTRIM(COALESCE(rod_size, ''))) = 'dross') = $1;
      `;
      const { rows } = await pool.query(query, [isDrossOrder]);
      return rows;
    } catch (error) {
      console.error("Error in getting admin dashboard cards data: ", error);
      throw error;
    }
  }

  async getActiveSaleOrdersAdminDashboard(
    userId,
    deliveryStartDate,
    deliveryEndDate,
    orderStatus,
    page = 1,
    requestedPageSize = 25,
    isDrossOrder = false,
    search = ""
  ) {
    try {
      const requestedPage = Number(page);
      const safePage = Number.isInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
      const parsedPageSize = Number(requestedPageSize);
      const pageSize =
        Number.isInteger(parsedPageSize) && parsedPageSize >= 10 && parsedPageSize <= 100
          ? parsedPageSize
          : 25;
      const offset = (safePage - 1) * pageSize;
      const filters = [];
      const filterValues = [];
      filterValues.push(Boolean(isDrossOrder));
      filters.push(`(LOWER(BTRIM(COALESCE(rod_size, ''))) = 'dross') = $${filterValues.length}`);
      if (deliveryStartDate) {
        filterValues.push(deliveryStartDate);
        filters.push(`delivery_date::date >= $${filterValues.length}::date`);
      }
      if (deliveryEndDate) {
        filterValues.push(deliveryEndDate);
        filters.push(`delivery_date::date <= $${filterValues.length}::date`);
      }
      if (orderStatus && orderStatus !== "all") {
        filterValues.push(orderStatus);
        filters.push(`order_status = $${filterValues.length}`);
      }
      const searchTerm = String(search || "").trim();
      if (searchTerm) {
        filterValues.push(`%${searchTerm}%`);
        const searchParameter = `$${filterValues.length}`;
        filters.push(`(
          client_name ILIKE ${searchParameter}
          OR id::text ILIKE ${searchParameter}
          OR sale_order_generation->'sale_order_details'->>'orderno' ILIKE ${searchParameter}
        )`);
      }
      const whereClause = filters.length ? ` WHERE ${filters.join(" AND ")}` : "";

      const countQuery = `SELECT COUNT(*) AS total_items FROM sales_orders${whereClause}`;
      const limitParameter = filterValues.length + 1;
      const offsetParameter = filterValues.length + 2;
      const ordersQuery = `
        SELECT *
        FROM sales_orders${whereClause}
        ORDER BY created_at DESC NULLS LAST, id DESC
        LIMIT $${limitParameter} OFFSET $${offsetParameter}
      `;

      const [countResult, ordersResult] = await Promise.all([
        pool.query(countQuery, filterValues),
        pool.query(ordersQuery, [...filterValues, pageSize, offset]),
      ]);
      const totalItems = Number(countResult.rows[0]?.total_items || 0);

      return {
        orders: ordersResult.rows,
        pagination: {
          page: safePage,
          pageSize,
          totalItems,
          totalPages: Math.ceil(totalItems / pageSize),
        },
      };
    } catch (error) {
      console.error("Error in getting active sale orders admin dashboard data:", error);
      throw error;
    }
  }

  async getOverdueReportData(id, userId) {
    try {
      const query = `SELECT
          osr.*,
          ci.complaint_status,
          ci.updated_at,
          so.receiving_details ->> 'completion_timestamp' AS receiving_completion_timestamp
      FROM overdue_summary_report osr
      LEFT JOIN complaint_info ci
          ON osr.sale_order_id = ci.sale_order_id
      LEFT JOIN sales_orders so
          ON osr.sale_order_id = so.id
      WHERE osr.is_deleted = false
          AND osr.is_collected = false
          AND LOWER(BTRIM(COALESCE(so.dispatch_type, ''))) <> 'advance'
          AND (
              ci.sale_order_id IS NULL
              OR ci.complaint_status = 'Closed'
          )
      ORDER BY osr.id DESC;`;

      const { rows } = await pool.query(query, []);

      return rows;
    } catch (error) {
      console.error("Error in getting overdue report data: ", error);
      throw error;
    }
  }

  async getPaymentCollectedData(userId, filters = {}) {
    try {
      const {
        page = 1,
        pageSize = 25,
        search = "",
        invoiceDateFrom = "",
        invoiceDateTo = "",
      } = filters;

      const safePage = Math.max(1, Number(page) || 1);
      const safePageSize = Math.max(10, Math.min(100, Number(pageSize) || 25));
      const offset = (safePage - 1) * safePageSize;

      const conditions = ["osr.is_deleted = false", "osr.is_collected = true"];
      const queryParams = [];

      // Search filter
      const searchTerm = String(search || "").trim();
      if (searchTerm) {
        queryParams.push(`%${searchTerm}%`);
        const pIdx = queryParams.length;
        conditions.push(
          `(osr.client_name ILIKE $${pIdx} OR osr.invoice_no ILIKE $${pIdx} OR osr.sale_order_id::text ILIKE $${pIdx})`
        );
      }

      // Date range filter: check receiving_completion_timestamp (or invoice_date)
      if (invoiceDateFrom) {
        queryParams.push(invoiceDateFrom);
        const pIdx = queryParams.length;
        conditions.push(
          `(COALESCE(so.receiving_details ->> 'completion_timestamp', osr.invoice_date::text)::date >= $${pIdx}::date)`
        );
      }
      if (invoiceDateTo) {
        queryParams.push(invoiceDateTo);
        const pIdx = queryParams.length;
        conditions.push(
          `(COALESCE(so.receiving_details ->> 'completion_timestamp', osr.invoice_date::text)::date <= $${pIdx}::date)`
        );
      }

      const whereClause = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

      // 1. Data Query (includes LEFT JOIN sales_orders & receiving_completion_timestamp)
      const dataQuery = `
      SELECT
        osr.*,
        ci.complaint_status,
        ci.updated_at AS complaint_updated_at,
        so.receiving_details ->> 'completion_timestamp' AS receiving_completion_timestamp
      FROM public.overdue_summary_report osr
      LEFT JOIN public.complaint_info ci
        ON osr.sale_order_id = ci.sale_order_id
      LEFT JOIN public.sales_orders so
        ON osr.sale_order_id = so.id
      ${whereClause}
      ORDER BY osr.id DESC
      LIMIT $${queryParams.length + 1} OFFSET $${queryParams.length + 2}
    `;

      // 2. Count & Summary Query
      const countQuery = `
      SELECT
        COUNT(*) AS total_items,
        COALESCE(SUM(ABS(osr.balance)), 0) AS total_collected_amount
      FROM public.overdue_summary_report osr
      LEFT JOIN public.sales_orders so
        ON osr.sale_order_id = so.id
      ${whereClause}
    `;

      const [dataResult, countResult] = await Promise.all([
        pool.query(dataQuery, [...queryParams, safePageSize, offset]),
        pool.query(countQuery, queryParams),
      ]);

      const totalItems = Number(countResult.rows[0]?.total_items || 0);
      const totalCollectedAmount = Number(countResult.rows[0]?.total_collected_amount || 0);

      return {
        orders: dataResult.rows,
        pagination: {
          page: safePage,
          pageSize: safePageSize,
          totalItems,
          totalPages: Math.ceil(totalItems / safePageSize) || 1,
        },
        summary: {
          totalItems,
          totalCollectedAmount,
        },
      };
    } catch (error) {
      console.error("Error in getPaymentCollectedData: ", error);
      throw error;
    }
  }

  // async updateOverdueSummaryReportInformation(id, userId, body) {
  //   try {
  //     const keys = Object.keys(body);
  //     if (keys.length === 0) {
  //       throw new Error("No fields provided to update.");
  //     }

  //     const collectionReasons = new Set([
  //       "tds_settlement",
  //       "material_return_credit_note",
  //       "advance_payment_received",
  //       "remaining_amount_settled",
  //       "custom",
  //     ]);
  //     const collectionDetails = body.collection_details;
  //     if (body.is_collected === true && !collectionDetails) {
  //       const error = new Error("A completion basis is required to mark payment collected.");
  //       error.statusCode = 400;
  //       error.isOperational = true;
  //       throw error;
  //     }
  //     if (collectionDetails !== undefined && collectionDetails !== null) {
  //       if (
  //         typeof collectionDetails !== "object" ||
  //         Array.isArray(collectionDetails) ||
  //         !collectionReasons.has(collectionDetails.reason)
  //       ) {
  //         const error = new Error("Invalid collection details or completion basis.");
  //         error.statusCode = 400;
  //         error.isOperational = true;
  //         throw error;
  //       }

  //       const referenceReasons = new Set([
  //         "tds_settlement",
  //         "material_return_credit_note",
  //         "advance_payment_received",
  //         "remaining_amount_settled",
  //         "custom",
  //       ]);
  //       if (
  //         (collectionDetails.reference !== undefined &&
  //           collectionDetails.reference !== null &&
  //           (typeof collectionDetails.reference !== "string" ||
  //             !referenceReasons.has(collectionDetails.reason))) ||
  //         (collectionDetails.customReason !== undefined &&
  //           collectionDetails.customReason !== null &&
  //           (typeof collectionDetails.customReason !== "string" ||
  //             collectionDetails.reason !== "custom"))
  //       ) {
  //         const error = new Error("Invalid collection reference or custom reason.");
  //         error.statusCode = 400;
  //         error.isOperational = true;
  //         throw error;
  //       }
  //     }

  //     const setClauses = [];
  //     const values = [];
  //     let paramIndex = 1;

  //     const allowedFields = [
  //       "sale_order_id",
  //       "invoice_date",
  //       "invoice_no",
  //       "client_name",
  //       "balance",
  //       "is_deleted",
  //       "is_collected",
  //       "collection_details",
  //     ];

  //     for (const key of keys) {
  //       if (allowedFields.includes(key)) {
  //         if (key === "collection_details") {
  //           setClauses.push(`${key} = $${paramIndex}::jsonb`);
  //           values.push(body[key] === null ? null : JSON.stringify(body[key]));
  //         } else {
  //           setClauses.push(`${key} = $${paramIndex}`);
  //           values.push(body[key]);
  //         }
  //         paramIndex++;
  //       }
  //     }

  //     if (setClauses.length === 0) {
  //       throw new Error("No valid fields provided to update.");
  //     }

  //     // Add the userId for updated_by securely using parameterization
  //     setClauses.push(`updated_by = $${paramIndex}`);
  //     values.push(userId);
  //     paramIndex++;

  //     // Use PostgreSQL's native NOW() function for the current timestamp
  //     setClauses.push(`updated_at = NOW()`);

  //     // Push the row id to the very end of the values array for the WHERE condition
  //     values.push(id);

  //     const query = `
  //       UPDATE public.overdue_summary_report
  //       SET ${setClauses.join(", ")}
  //       WHERE id = $${paramIndex}
  //       RETURNING *;
  //     `;

  //     // Executing the query matching your reference style
  //     const { rows } = await pool.query(query, values);
  //     return rows[0]; // Returning the single updated row
  //   } catch (error) {
  //     console.error("Error in updating overdue summary report information: ", error);
  //     throw error;
  //   }
  // }

  async updateOverdueSummaryReportInformation(id, userId, body) {
    try {
      const keys = Object.keys(body);

      if (keys.length === 0) {
        throw new Error("No fields provided to update.");
      }

      const collectionReasons = new Set([
        "tds_settlement",
        "material_return_credit_note",
        "advance_payment_received",
        "remaining_amount_settled",
        "custom",
      ]);

      const collectionDetails = body.collection_details;

      if (body.is_collected === true && !collectionDetails) {
        const error = new Error("A completion basis is required to mark payment collected.");
        error.statusCode = 400;
        error.isOperational = true;
        throw error;
      }

      if (collectionDetails !== undefined && collectionDetails !== null) {
        if (
          typeof collectionDetails !== "object" ||
          Array.isArray(collectionDetails) ||
          !collectionReasons.has(collectionDetails.reason)
        ) {
          const error = new Error("Invalid collection details or completion basis.");
          error.statusCode = 400;
          error.isOperational = true;
          throw error;
        }

        if (
          (collectionDetails.reference !== undefined &&
            collectionDetails.reference !== null &&
            typeof collectionDetails.reference !== "string") ||
          (collectionDetails.customReason !== undefined &&
            collectionDetails.customReason !== null &&
            (typeof collectionDetails.customReason !== "string" ||
              collectionDetails.reason !== "custom"))
        ) {
          const error = new Error("Invalid collection reference or custom reason.");
          error.statusCode = 400;
          error.isOperational = true;
          throw error;
        }
      }

      const setClauses = [];
      const values = [];
      let paramIndex = 1;

      let balanceParamIndex = null;

      const allowedFields = [
        "sale_order_id",
        "invoice_date",
        "invoice_no",
        "client_name",
        "balance",
        "is_deleted",
        "is_collected",
        "collection_details",
      ];

      for (const key of keys) {
        if (allowedFields.includes(key)) {
          if (key === "collection_details") {
            setClauses.push(`${key} = $${paramIndex}::jsonb`);
            values.push(body[key] === null ? null : JSON.stringify(body[key]));
          } else {
            if (key === "balance") {
              setClauses.push(`${key} = $${paramIndex}::numeric`);
              balanceParamIndex = paramIndex;
            } else {
              setClauses.push(`${key} = $${paramIndex}`);
            }

            values.push(body[key]);
          }

          paramIndex++;
        }
      }

      if (setClauses.length === 0) {
        throw new Error("No valid fields provided to update.");
      }

      // Add updated_by
      const updatedByParamIndex = paramIndex;

      setClauses.push(`updated_by = $${paramIndex}`);
      values.push(userId);
      paramIndex++;

      // Add updated_at
      setClauses.push(`updated_at = NOW()`);

      // Add balance update history
      if (balanceParamIndex !== null) {
        setClauses.push(`
        balance_update_history = COALESCE(balance_update_history, '[]'::jsonb) ||
        jsonb_build_array(
          jsonb_build_object(
            'previous_balance', balance,
            'current_balance', $${balanceParamIndex}::numeric,
            'updated_by', $${updatedByParamIndex}::integer,
            'updated_at', NOW()
          )
        )
      `);
      }

      // Add row ID
      values.push(id);

      const query = `
      UPDATE public.overdue_summary_report
      SET ${setClauses.join(", ")}
      WHERE id = $${paramIndex}
      RETURNING *;
    `;

      const { rows } = await pool.query(query, values);

      return rows[0];
    } catch (error) {
      console.error("Error in updating overdue summary report information: ", error);
      throw error;
    }
  }

  async completeSOGenerationRequestFromTally(id, userId, document_url, sale_order) {
    const pdfUrl = document_url;

    try {
      if (typeof pdfUrl !== "string" || !pdfUrl.trim()) {
        throw new Error("SO order update stopped because the PDF URL is missing.");
      }

      const crmQuery = `
      SELECT c.crm 
      FROM sales_orders so 
      INNER JOIN customers c ON so.client_name = c.company_name OR so.client_name::text = ANY(c.child_companies)
      WHERE so.id = $1
    `;
      const crmResult = await pool.query(crmQuery, [parseInt(id)]);

      if (crmResult.rows.length === 0) {
        throw new Error("Please Assign CRM First");
      }

      // Extract the crmId (defaulting to null if the record isn't found)
      const crmId = crmResult.rows[0].crm;

      const soGenerationComplete = ORDER_STAGES.so_generation_completed_stage;

      const query = `
        UPDATE public.sales_orders
        SET sale_order_generation = COALESCE(sale_order_generation, '{}'::jsonb) || jsonb_build_object(
            'so_order_completed_at', now(),
            'document_url', $3::text,
            'sale_order_details', $6::jsonb
        ),
        order_status = $5,
        assigned_to = $4,
        updated_at = now(),
        updated_by = $2
        WHERE id = $1
        RETURNING *;
      `;

      try {
        const notif = await createNotification(
          crmId,
          `Sale Order for Order ID: ${id} is created from Accounts Team!`,
          "so_generation_completion_notification"
        );
        emitToUser(crmId, "new_notification", notif);
      } catch (error) {
        console.log("error while sending notification: ", error);
      }

      const { rows } = await pool.query(query, [
        id,
        userId,
        pdfUrl,
        crmId,
        soGenerationComplete,
        JSON.stringify(sale_order),
      ]);

      const soExecutiveResult = await pool.query(
        `SELECT id FROM users WHERE role = 'Sale Order Executive' AND department = 'Accounts' LIMIT 1`
      );
      const soExecutiveId = soExecutiveResult.rows[0]?.id;

      if (soExecutiveId) {
        const notif = await createNotification(
          soExecutiveId,
          `Tally data has been fetched for Order ID: ${id}. Please refresh the page.`,
          "tally_so_data_fetched_notification"
        );
        emitToUser(soExecutiveId, "new_notification", notif);
        console.log(
          `Tally refresh notification ${notif.id} sent to Sale Order Executive ${soExecutiveId} for Order ID ${id}`
        );
      } else {
        console.error("Sale Order Executive not found for Tally notification");
      }

      return rows[0];
    } catch (error) {
      console.log("error in completing so generation request from tally: ", error);
      try {
        await errorLogsService.createErrorLog(
          "so-orders-from-tally",
          error.message || "Failed to save Tally sales order.",
          {
            orderId: id,
            userId,
            pdfUrl: pdfUrl || null,
            saleOrder: sale_order,
            error: {
              name: error.name,
              message: error.message,
              code: error.code,
              stack: error.stack,
            },
          }
        );
      } catch (logError) {
        console.error("Failed to save Tally SO error details:", logError);
      }
      throw error;
    }
  }

  async checkCrmExists(orderId) {
    try {
      const query = `SELECT 1
      FROM public.sales_orders
      WHERE id = $1
        AND sale_order_generation->>'so_order_completed_at' IS NOT NULL;`;
      const { rowCount } = await pool.query(query, [Number(orderId)]);
      return rowCount > 0;
    } catch (error) {
      console.error("Error in checking CRM existence for orderId: ", error);
      throw error;
    }
  }

  async findMissingTallyOrderCrns(crn) {
    const orderId = Number(crn);

    if (!Number.isInteger(orderId) || orderId <= 0) {
      return [crn];
    }

    const { rowCount } = await pool.query(`SELECT 1 FROM public.sales_orders WHERE id = $1`, [
      orderId,
    ]);

    return rowCount === 0 ? [orderId] : [];
  }

  async receiveSoOrdersFromTally(so_orders, pdfUrl) {
    try {
      const soOrders = so_orders.salesOrders;

      // console.log("Received SO Orders from Tally: ", soOrders);
      // console.log("terms of deliver: ", soOrders[0]?.terms_of_delivery);

      // Use Promise.all and map to ensure all async operations finish
      // before returning the success response
      await Promise.all(
        soOrders.map(async (sale_order) => {
          const orderId = parseInt(sale_order?.terms_of_delivery, 10);

          if (!Number.isInteger(orderId)) {
            throw new Error("Order ID is required");
          }

          // Pass the pdfUrl to your generation function so it can be saved in the DB
          await this.completeSOGenerationRequestFromTally(
            orderId,
            5,
            pdfUrl, // <-- Pass the S3 URL here
            sale_order
          );
        })
      );

      return {
        status: "success",
        message: "SO orders received from Tally successfully",
      };
    } catch (error) {
      console.error("Error in processing SO orders from Tally: ", error);
      throw error;
    }
  }

  async updateInvoiceAndDispatchInfoFromTally(orderId, dispatchData, userId, total_invoice_amount) {
    try {
      const { actual_dispatch_date, invoices, invoice_completed_at } = dispatchData;

      // 1. Fetch current invoice_and_dispatch from the database
      // const fetchQuery = `SELECT invoice_and_dispatch, client_name FROM public.sales_orders WHERE id = $1`;
      const fetchQuery = `SELECT so.invoice_and_dispatch, so.client_name, EXISTS ( SELECT 1 FROM users u WHERE u.id::text = so.invoice_and_dispatch->>'assign_to' AND u.role = 'Invoice Executive' AND u.department = 'Accounts' ) AS is_assigned_to_invoice_executive FROM public.sales_orders so WHERE so.id = $1`;
      const { rows } = await pool.query(fetchQuery, [orderId]);

      if (rows.length === 0) {
        throw new Error("Sales order not found");
      }

      if (!rows[0].is_assigned_to_invoice_executive) {
        throw new ForbiddenError("Sales order is not assigned to an Invoice Executive");
      }

      // 2. Parse existing data or initialize an empty structure
      let currentDispatchInfo = rows[0].invoice_and_dispatch || {};

      if (!currentDispatchInfo.invoices) {
        currentDispatchInfo.invoices = [];
      }

      // 3. Check for existing invoice and RETURN EARLY if found
      if (invoices && invoices.length > 0) {
        const incomingInvoiceNo = invoices[0].invoice;
        const invoiceExists = currentDispatchInfo.invoices.some(
          (inv) => inv.invoice === incomingInvoiceNo
        );

        if (invoiceExists) {
          console.log(
            `Invoice ${incomingInvoiceNo} already exists for Order ID: ${orderId}. Aborting update to maintain single invoice rule.`
          );
          // Return immediately. No data is changed, no notifications sent.
          return rows[0];
        }
      }

      // 4. Incrementally update fields based on what was passed in the request
      if (actual_dispatch_date) {
        currentDispatchInfo.actual_dispatch_date = actual_dispatch_date;
      }

      let assignToStr = ``;

      if (invoice_completed_at) {
        const thankYouAndIntimationStage = ORDER_STAGES.thank_you_and_intimation_stage;
        currentDispatchInfo.invoice_completed_at = invoice_completed_at;
        currentDispatchInfo.total_invoice_amount = total_invoice_amount;
        assignToStr = `,assigned_to = (SELECT crm FROM public.customers WHERE company_name = public.sales_orders.client_name OR public.sales_orders.client_name::text = ANY(child_companies) LIMIT 1), order_status = '${thankYouAndIntimationStage}'`;

        const sendNotificationToCrm = async (order_id) => {
          try {
            const crmIdResult = await pool.query(
              `select c.crm from sales_orders so inner join customers c on so.client_name = c.company_name or so.client_name = any(c.child_companies)
          where so.id = $1`,
              [order_id]
            );

            if (crmIdResult.rows.length === 0 || crmIdResult.rows[0].crm === null) {
              throw new Error("Please Assign CRM First");
            }
            const crmId = crmIdResult.rows[0].crm;

            const notif = await createNotification(
              crmId,
              `Invoice & Dispatch Phase Completed for Order ID: ${orderId}.`,
              "invoice_and_dispatch_completed_notification_to_crm"
            );
            emitToUser(crmId, "new_notification", notif);
          } catch (error) {
            console.log("error while sending notification to crm: ", error);
          }
        };

        sendNotificationToCrm(orderId);
      }

      // 5. Append new invoice and save to overdue summary report
      if (invoices && Array.isArray(invoices) && invoices.length > 0) {
        console.log("Processing new invoice -> ", invoices);

        const clientName = rows[0].client_name || null;
        const invoiceDate = invoices[0].dispatch_timestamp || null;
        const invoiceNo = invoices[0].invoice || null;
        const invoiceUrl = invoices[0].invoice_url || null;

        // const insertQuery = `INSERT INTO public.overdue_summary_report (
        //     sale_order_id,
        //     invoice_date,
        //     invoice_no,
        //     client_name,
        //     balance,
        //     invoice_url
        // )
        // VALUES (
        //     $1,
        //     $2,
        //     $3,
        //     $4,
        //     $6,
        //     $5
        // )`;

        // await pool.query(insertQuery, [
        //   orderId,
        //   invoiceDate,
        //   invoiceNo,
        //   clientName,
        //   invoiceUrl,
        //   total_invoice_amount,
        // ]);

        currentDispatchInfo.invoices = [...currentDispatchInfo.invoices, ...invoices];
      }

      // 6. Save the merged data back to the database
      const updateQuery = `
      UPDATE public.sales_orders
      SET 
        invoice_and_dispatch = $1::jsonb,
        updated_at = now(),
        updated_by = $2
        ${assignToStr}
      WHERE id = $3
      RETURNING *;
    `;

      const updateResult = await pool.query(updateQuery, [
        JSON.stringify(currentDispatchInfo),
        userId,
        orderId,
      ]);

      return updateResult.rows[0];
    } catch (error) {
      console.error("Error in updateDispatchInfo: ", error);
      throw error;
    }
  }

  async receiveInvoiceDetailsFromTally(
    actual_dispatch_date,
    invoice_number,
    quantity,
    total_invoice_amount,
    userId = 10,
    crn
  ) {
    try {
      // console.log("Received Invoice Details from Tally: ", {
      //   actual_dispatch_date,
      //   invoice_number,
      //   quantity,
      //   total_invoice_amount,
      //   crn
      // });

      // 1. Extract orderId from invoice_number
      // e.g., "2026-27/071" -> "071" -> 71
      const invoiceParts = invoice_number.split("/");
      const orderIdString = invoiceParts[invoiceParts.length - 1];
      const orderId = parseInt(crn, 10);

      if (isNaN(orderId)) {
        throw new Error(`Invalid order ID ${orderId}`);
      }

      const isInvoiceAlreadyExists = await pool.query(
        `SELECT COALESCE(jsonb_array_length(invoice_and_dispatch->'invoices'), 0) > 0 AS has_invoices
        FROM sales_orders
        WHERE id = $1;`,
        [orderId]
      );

      if (isInvoiceAlreadyExists.rows[0]?.has_invoices) {
        console.log(
          `Invoice already exists for Order ID: ${orderId}. Aborting update to maintain single invoice rule.`
        );

        const error = new Error(
          `Invoice already exists for Order ID: ${orderId}. No update performed.`
        );
        error.statusCode = HTTP_STATUS.CONFLICT;

        throw error;
      }

      // 2. Format the dispatch data
      const dispatchData = {
        actual_dispatch_date: actual_dispatch_date,
        invoices: [
          {
            invoice: invoice_number,
            quantity_dispatched: quantity,
            invoice_url: null,
            dispatch_timestamp: new Date().toISOString(), // Creates timestamp like "2026-08-18T10:22:59.557Z"
          },
        ],
        invoice_completed_at: new Date().toISOString(),
      };

      // 3. Call the update function
      // (Using `this.` assuming both functions belong to the same class/service)
      const updateResult = await this.updateInvoiceAndDispatchInfoFromTally(
        orderId,
        dispatchData,
        userId,
        total_invoice_amount
      );

      console.log(`Successfully updated invoice & dispatch info for Order ID: ${orderId}`);
      return updateResult;
    } catch (error) {
      console.error("Error in processing invoice details from Tally: ", error);
      throw error;
    }
  }

  async receiveInterestNoteDetailsFromTally(body) {
    try {
      // 1. Extract the order ID from bill_reference (e.g., "2026-27/391" -> 391)
      // if (!body.bill_reference) {
      //   const error = new Error(
      //     "bill_reference is missing in the request body",
      //   );
      //   error.statusCode = 400;
      //   throw error;
      // }

      // const orderId = parseInt(body.crn, 10);

      const original_invoice_number = body.original_invoice_number;

      const orderDetailsFromInvoice = await pool.query(
        `SELECT so.*
        FROM sales_orders AS so
        CROSS JOIN LATERAL jsonb_array_elements(
            so.invoice_and_dispatch->'invoices'
        ) AS inv
        WHERE inv->>'invoice' = $1
        ORDER BY so.id DESC
        LIMIT 1;`,
        [original_invoice_number]
      );

      if (orderDetailsFromInvoice.rows.length === 0) {
        throw new Error(
          `Could not find order details using invoice number: ${original_invoice_number}`
        );
      }

      const orderId = parseInt(orderDetailsFromInvoice.rows[0]?.id, 10);

      const orderDetails = await pool.query(`SELECT * FROM sales_orders WHERE id = $1`, [orderId]);

      if (orderDetails.rows.length === 0) {
        const error = new Error(`Sales order not found for ID: ${orderId}`);
        error.statusCode = 404;
        throw error;
      }

      const collect_interest_from_client =
        orderDetails.rows[0].payment_status?.collect_interest_from_client;

      if (collect_interest_from_client === false) {
        const error = new Error(`Interest Note is rejected for Order ID: ${orderId}`);
        error.statusCode = 422;
        throw error;
      }

      if (collect_interest_from_client === undefined) {
        const error = new Error(`Interest Note is not Approved for Order ID: ${orderId}`);
        error.statusCode = 400;
        throw error;
      }

      console.log("Extracted Order ID from bill_reference: ", orderId);

      // Split by '/' and take the last element, then parse it as an integer
      // const idString = body.bill_reference.split("/").pop();
      // const orderId = parseInt(idString, 10);

      if (isNaN(orderId)) {
        const error = new Error(`Invalid ID extracted from bill_reference: ${body.bill_reference}`);
        error.statusCode = 400;
        throw error;
      }

      // 2. Build the payload for the JSONB column
      const paymentPayload = {
        // Replicate frontend behavior: mark the timestamp when this was executed
        interest_note_issued_on_timestamp: new Date().toISOString(),

        // Save the entire Tally webhook/request body inside this key
        interest_note_details_from_tally: body,
      };

      // 3. Send Notification to CRM
      const sendNotificationToCrm = async (order_id) => {
        try {
          const crmIdResult = await pool.query(
            `SELECT c.crm FROM sales_orders so 
           INNER JOIN customers c ON so.client_name = c.company_name OR so.client_name = ANY(c.child_companies)
           WHERE so.id = $1`,
            [order_id]
          );

          if (crmIdResult.rows.length === 0 || crmIdResult.rows[0].crm === null) {
            console.log(`Notification skipped: No CRM assigned for Order ID ${order_id}`);
            return;
          }

          const crmId = crmIdResult.rows[0].crm;

          // Assuming createNotification and emitToUser are available in this file
          const notif = await createNotification(
            crmId,
            `Interest Note Work has been completed for Order ID: ${order_id}.`,
            "interest_note_issue_completed_notification_to_crm"
          );
          emitToUser(crmId, "new_notification", notif);
        } catch (error) {
          console.log("Error while sending notification to crm: ", error);
        }
      };

      // Trigger the notification asynchronously
      sendNotificationToCrm(orderId);

      // 4. Update the database using PostgreSQL JSONB merge
      const query = `
      UPDATE public.sales_orders
      SET payment_status = COALESCE(payment_status, '{}'::jsonb) || $1::jsonb,
          updated_at = now()
      WHERE id = $2
      RETURNING *;
    `;

      const values = [JSON.stringify(paymentPayload), orderId];
      const { rows } = await pool.query(query, values);

      if (rows.length === 0) {
        const error = new Error(`Sales order not found for ID: ${orderId}`);
        error.statusCode = 404;
        throw error;
      }

      return rows[0];
    } catch (error) {
      console.error("Error in receiveInterestNoteDetailsFromTally: ", error);
      throw error;
    }
  }

  async updateInvoiceBillFromTally(body) {
    try {
      const { date, party_name, voucher_number, bill_allocations } = body;

      const invoiceNotFound = [];
      const invoiceFound = [];
      const voucherAlreadyExists = [];

      for (const allocation of bill_allocations) {
        const { bill_name, bill_type, amount, crn } = allocation;

        const sale_order_id = parseInt(crn, 10);

        let billNameData;
        if (isNaN(sale_order_id)) {
          billNameData = await pool.query(
            `
          SELECT *
          FROM overdue_summary_report
          WHERE invoice_no = $1
          ORDER BY id DESC
          LIMIT 1
          `,
            [bill_name]
          );
        } else {
          billNameData = await pool.query(
            `
          SELECT *
          FROM overdue_summary_report
          WHERE sale_order_id = $1
          ORDER BY id DESC
          LIMIT 1
          `,
            [sale_order_id]
          );
        }

        if (billNameData.rows.length === 0) {
          console.log(`No record found for invoice_no: ${bill_name}`);
          invoiceNotFound.push(bill_name);
          continue;
        }

        if (billNameData.rows[0].transactions) {
          const existingTransactions = billNameData.rows[0].transactions;
          const isVoucherExists = existingTransactions.some(
            (tx) => tx.voucher_number === voucher_number
          );

          if (isVoucherExists) {
            console.log(
              `Voucher number ${voucher_number} already exists for invoice_no: ${bill_name}`
            );
            voucherAlreadyExists.push(voucher_number);
            continue;
          }
        }

        invoiceFound.push(bill_name);

        const { id } = billNameData.rows[0];

        // Generate a unique ID for every transaction/payment
        const billId = crypto.randomUUID();

        const transaction = {
          billId,
          party_name,
          voucher_number,
          bill_type,
          amount,
          date,
        };

        await pool.query(
          `
          UPDATE overdue_summary_report
          SET
            transactions = COALESCE(transactions, '[]'::jsonb)
                          || jsonb_build_array($1::jsonb),

            balance = COALESCE(balance, 0) - $2,

            updated_at = now()

          WHERE id = $3
        `,
          [JSON.stringify(transaction), amount, id]
        );
      }

      return {
        invoiceFound,
        invoiceNotFound,
        voucherAlreadyExists,
      };
    } catch (error) {
      console.log("Error updating invoice bill from Tally:", error);
      throw error;
    }
  }

  async updateInvoicePdfUrl(orderId, invoiceNumber, invoiceUrl, userId) {
    try {
      // 1. Fetch current invoice_and_dispatch JSON from sales_orders
      const fetchQuery = `SELECT invoice_and_dispatch FROM public.sales_orders WHERE id = $1`;
      const { rows } = await pool.query(fetchQuery, [orderId]);

      if (rows.length === 0) {
        throw new Error(`Sales order with ID ${orderId} not found`);
      }

      let currentDispatchInfo = rows[0].invoice_and_dispatch || {};

      // 2. Find the specific invoice in the JSON array and update the URL
      let invoiceFound = false;
      if (currentDispatchInfo.invoices && Array.isArray(currentDispatchInfo.invoices)) {
        currentDispatchInfo.invoices = currentDispatchInfo.invoices.map((inv) => {
          if (inv.invoice === invoiceNumber) {
            invoiceFound = true;
            // Append the new invoice_url to this specific invoice object
            return { ...inv, invoice_url: invoiceUrl };
          }
          return inv;
        });
      }

      if (!invoiceFound) {
        throw new Error(`Invoice number ${invoiceNumber} not found in Order ID ${orderId}.`);
      }

      // 3. Update the sales_orders table with the modified JSON array
      const updateSalesOrderQuery = `
      UPDATE public.sales_orders
      SET 
        invoice_and_dispatch = $1::jsonb,
        updated_at = now(),
        updated_by = $2
      WHERE id = $3
      RETURNING *;
    `;

      const updateResult = await pool.query(updateSalesOrderQuery, [
        JSON.stringify(currentDispatchInfo),
        userId,
        orderId,
      ]);

      // 4. Update the overdue_summary_report table corresponding row
      const updateOverdueQuery = `
      UPDATE public.overdue_summary_report
      SET invoice_url = $1
      WHERE sale_order_id = $2 AND invoice_no = $3
    `;

      await pool.query(updateOverdueQuery, [invoiceUrl, orderId, invoiceNumber]);

      // Return the updated sales order record
      return updateResult.rows[0];
    } catch (error) {
      console.error("Error in updating invoice URL: ", error);
      throw error;
    }
  }

  async updateDeliveryAndWeightInformationFromTally(id, userId, body) {
    try {
      const {
        actual_delivery_timestamp,
        delivery_status,
        weight_difference_in_kg,
        settlement,
        cn_or_dn_issue_status,
        cn_or_dn_issue_timestamp,
        quality_confirmation_status,
        quality_confirmation_timestamp,
        cn_dn_document_url,
      } = body;

      // Dynamically build the payload so we only update provided fields.
      // This prevents overwriting existing data with nulls during partial updates.
      const deliveryPayload = {};

      if (actual_delivery_timestamp !== undefined) {
        deliveryPayload.actual_delivery_timestamp = actual_delivery_timestamp;
      }
      if (delivery_status !== undefined) {
        deliveryPayload.delivery_status = delivery_status;
      }
      if (weight_difference_in_kg !== undefined) {
        // Map the input variable to the specific DB column key and ensure it's a float
        deliveryPayload.weight_difference_in_kg = parseFloat(weight_difference_in_kg);
      }
      if (settlement !== undefined) {
        deliveryPayload.settlement = settlement;

        const sendNotificationToJuniorAccountant = async (order_id) => {
          try {
            const juniorAccountantIdResult = await pool.query(
              `select id, email_id from users where role = 'Junior Accountant' and department = 'Accounts' LIMIT 1`
            );

            const juniorAccountantId = juniorAccountantIdResult.rows[0]?.id;
            const juniorAccountantEmail = juniorAccountantIdResult.rows[0]?.email_id;

            if (!juniorAccountantId) {
              throw new Error("Junior Accountant not found");
            }

            const notif = await createNotification(
              juniorAccountantId,
              `Please Create ${settlement === "CN Issue" ? "Credit" : "Debit"} Note for Order ID: ${order_id}.`,
              "cn_dn_issue_notification_to_junior_accountant"
            );
            emitToUser(juniorAccountantId, "new_notification", notif);

            if (juniorAccountantEmail) {
              const orderDetails = await pool.query(
                `SELECT client_name, quantity_mt, rod_size, delivery_date, dispatch_type FROM sales_orders WHERE id = $1`,
                [order_id]
              );
            }
          } catch (error) {
            console.log("error while sending notification to junior accountant: ", error);
          }
        };

        if (settlement === "CN Issue" || settlement === "DN Issue") {
          sendNotificationToJuniorAccountant(id);
        }
      }
      if (cn_or_dn_issue_status !== undefined) {
        deliveryPayload.cn_or_dn_issue_status = cn_or_dn_issue_status;

        deliveryPayload.cn_dn_details_from_tally = {
          document_type: body.document_type || null,
          credit_debit_note_number: body.credit_debit_note_number || null,
          credit_debit_note_amount: body.credit_debit_note_amount || null,
          credit_debit_note_quantity: body.credit_debit_note_quantity || null,
          original_invoice_number: body.original_invoice_number || null,
        };

        const sendNotificationToCrm = async (order_id) => {
          try {
            const crmIdResult = await pool.query(
              `select c.crm from sales_orders so inner join customers c on so.client_name = c.company_name or so.client_name = any(c.child_companies)
          where so.id = $1`,
              [order_id]
            );

            if (crmIdResult.rows.length === 0 || crmIdResult.rows[0].crm === null) {
              throw new Error("Please Assign CRM First");
            }
            const crmId = crmIdResult.rows[0].crm;

            const notif = await createNotification(
              crmId,
              `CN/DN has been issued for Order ID: ${order_id}.`,
              "cn_dn_issue_completed_notification_to_crm"
            );
            emitToUser(crmId, "new_notification", notif);
          } catch (error) {
            console.log("error while sending notification to crm: ", error);
          }
        };

        if (cn_or_dn_issue_status === true) {
          sendNotificationToCrm(id);
        }
      }
      if (cn_or_dn_issue_timestamp !== undefined) {
        deliveryPayload.cn_or_dn_issue_timestamp = cn_or_dn_issue_timestamp;
      }
      if (quality_confirmation_status !== undefined) {
        deliveryPayload.quality_confirmation_status = quality_confirmation_status;
      }
      if (quality_confirmation_timestamp !== undefined) {
        deliveryPayload.quality_confirmation_timestamp = quality_confirmation_timestamp;
      }
      if (cn_dn_document_url !== undefined) {
        deliveryPayload.cn_dn_document_url = cn_dn_document_url;
      }
      const query = `
        UPDATE public.sales_orders
        SET delivery_and_weight = COALESCE(delivery_and_weight, '{}'::jsonb) || $2::jsonb,
            updated_at = now(),
            updated_by = $1
        WHERE id = $3
        RETURNING *;
      `;

      const values = [userId, JSON.stringify(deliveryPayload), id];

      const { rows } = await pool.query(query, values);

      return rows.length ? rows[0] : null;
    } catch (error) {
      console.error("error in updating delivery and weight information: ", error);
      throw error;
    }
  }

  async getCreditDebitNoteFromTally(
    document_type,
    credit_debit_note_number,
    credit_debit_note_amount,
    credit_debit_note_quantity,
    pdfUrl,
    original_invoice_number
  ) {
    try {
      // 1. Extract Order ID from the credit note number (e.g., 'CN/666' -> 666)
      // const orderIdParts = credit_debit_note_number.split("/");

      // const invoiceNumber = parseInt(original_invoice_number, 10);

      // if (!invoiceNumber || isNaN(invoiceNumber)) {
      //   throw new Error(
      //     `Invalid original_invoice_number format. Could not extract Order ID from: ${original_invoice_number}`,
      //   );
      // }

      const currentCompany = process.env.COMPANY_NAME || "DefaultCompany";
      const orderDetailsUsingInvoiceNumber = await pool.query(
        `SELECT so.*
        FROM sales_orders so
        CROSS JOIN LATERAL jsonb_array_elements(
            so.invoice_and_dispatch->'invoices'
        ) AS inv
        WHERE split_part(inv->>'invoice', '/', ${currentCompany === "Mittalu Pvt Ltd" ? "3" : "2"}) = $1
        ORDER BY so.id DESC
        LIMIT 1;`,
        [original_invoice_number]
      );

      if (orderDetailsUsingInvoiceNumber.rows.length === 0) {
        throw new Error(
          `Could not find order details using invoice number: ${original_invoice_number}`
        );
      }

      const orderId = parseInt(orderDetailsUsingInvoiceNumber.rows[0]?.id, 10);

      if (!orderId || isNaN(orderId)) {
        throw new Error(
          `Invalid credit_debit_note_number format. Could not extract Order ID from: ${credit_debit_note_number}`
        );
      }

      // 2. Static User ID as requested
      const userId = 14;

      // 3. Construct the body for the update function
      const body = {
        document_type: document_type,
        credit_debit_note_number: credit_debit_note_number,
        credit_debit_note_amount: credit_debit_note_amount,
        credit_debit_note_quantity: credit_debit_note_quantity,
        original_invoice_number: original_invoice_number,
        cn_dn_document_url: pdfUrl,
        cn_or_dn_issue_status: true,
        // actual_delivery_timestamp: new Date().toISOString(), // e.g., "2026-07-23T06:07:55.526Z"
        cn_or_dn_issue_timestamp: new Date().toISOString(), // Included for consistency
      };

      // 4. Call the update function
      const updatedOrder = await this.updateDeliveryAndWeightInformationFromTally(
        orderId,
        userId,
        body
      );

      const overdueInvoice = await pool.query(
        `SELECT id, balance, transactions
         FROM overdue_summary_report
         WHERE sale_order_id = $2
           AND (
             invoice_no = $1
             OR split_part(invoice_no, '/', ${currentCompany === "Mittalu Pvt Ltd" ? "3" : "2"}) = $1
           )
           AND is_deleted = false
         ORDER BY id DESC
         LIMIT 1`,
        [original_invoice_number, orderId]
      );

      if (overdueInvoice.rows.length > 0) {
        const overdueRow = overdueInvoice.rows[0];
        const existingTransactions = Array.isArray(overdueRow.transactions)
          ? overdueRow.transactions
          : [];
        const duplicateNote = existingTransactions.some(
          (transaction) =>
            transaction.credit_debit_note_number === credit_debit_note_number ||
            transaction.voucher_number === credit_debit_note_number
        );

        if (!duplicateNote) {
          const noteAmount = Number.parseFloat(String(credit_debit_note_amount));
          if (!Number.isFinite(noteAmount)) {
            throw new Error(`Invalid credit/debit note amount: ${credit_debit_note_amount}`);
          }

          const noteType = String(document_type || "").trim();
          const isCreditNote =
            /credit/i.test(noteType) || /^cn\b/i.test(noteType) || /^c\/n\b/i.test(noteType);
          const signedAmount = isCreditNote ? -noteAmount : noteAmount;
          const adjustment = {
            bill_type: isCreditNote ? "Credit Note" : "Debit Note",
            voucher_number: credit_debit_note_number,
            credit_debit_note_number: credit_debit_note_number,
            credit_debit_note_quantity: credit_debit_note_quantity,
            amount: signedAmount,
            date: new Date().toISOString(),
            original_invoice_number,
          };

          await pool.query(
            `UPDATE overdue_summary_report
             SET transactions = COALESCE(transactions, '[]'::jsonb)
                               || jsonb_build_array($1::jsonb),
                 balance = COALESCE(balance, 0) + $2,
                 updated_at = NOW()
             WHERE id = $3`,
            [JSON.stringify(adjustment), signedAmount, overdueRow.id]
          );
        }
      }

      return updatedOrder;
    } catch (error) {
      console.log("error in getting credit note from tally: ", error);
      throw error;
    }
  }

  async getSalesTeamDashboardPendingOrdersData(userId) {
    try {
      const query = `
        SELECT
            -- Pending Metrics
            COUNT(*) FILTER (
                WHERE
                    dispatch_info->>'dispatch_type'
                        IS DISTINCT FROM 'Dispatched'
                    AND dispatch_info->>'dispatch_type'
                        IS DISTINCT FROM 'Order Cancel'
                    AND NOT EXISTS (
                        SELECT 1
                        FROM jsonb_array_elements(
                            CASE
                                WHEN jsonb_typeof(dispatch_info->'history') = 'array'
                                THEN dispatch_info->'history'
                                ELSE '[]'::jsonb
                            END
                        ) AS h
                        WHERE h->>'dispatch_type' = 'Dispatched'
                    )
            ) AS total_pending_orders,

            COALESCE(SUM(quantity_mt) FILTER (
                WHERE
                    dispatch_info->>'dispatch_type'
                        IS DISTINCT FROM 'Dispatched'
                    AND dispatch_info->>'dispatch_type'
                        IS DISTINCT FROM 'Order Cancel'
                    AND NOT EXISTS (
                        SELECT 1
                        FROM jsonb_array_elements(
                            CASE
                                WHEN jsonb_typeof(dispatch_info->'history') = 'array'
                                THEN dispatch_info->'history'
                                ELSE '[]'::jsonb
                            END
                        ) AS h
                        WHERE h->>'dispatch_type' = 'Dispatched'
                    )
            ), 0) AS total_pending_quantity_mt

        FROM public.sales_orders

        -- Global filter for credit limit approval
        WHERE credit_limit_info->>'credit_limit_request_approval_status'
              IS DISTINCT FROM 'false'
          AND LOWER(BTRIM(COALESCE(rod_size, ''))) <> 'dross';
      `;

      const { rows } = await pool.query(query, []);
      return rows;
    } catch (error) {
      throw error;
    }
  }

  async getSalesTeamDashboardDelayDispatchTillDate(userId) {
    try {
      const query = `SELECT
          COUNT(*) AS total_pending_orders,
          COALESCE(SUM(quantity_mt), 0) AS total_pending_quantity
        FROM sales_orders
        WHERE delivery_date <= CURRENT_DATE and vehicle_arrangement->>'actual_deliver_date' is null;
      `;

      const { rows } = await pool.query(query, []);
      return rows;
    } catch (error) {
      throw error;
    }
  }

  async getSalesTeamDashboardPendingDispatchOverview(userId) {
    try {
      const query = `
      SELECT
        delivery_date,
        json_agg(
          json_build_object(
            'client_name', client_name,
            'quantity_mt', quantity_mt,
            'bundle', quantity_mt / 3.0,
            'orderno', sale_order_generation->'sale_order_details'->>'orderno'
          )
          ORDER BY client_name
        ) AS client_orders,
        COUNT(*) AS pending_orders,
        COALESCE(SUM(quantity_mt), 0) AS quantity_mt
      FROM public.sales_orders
      WHERE
        delivery_and_weight->>'actual_delivery_timestamp' IS NULL

        AND credit_limit_info->>'credit_limit_request_approval_status'
            IS DISTINCT FROM 'false'

        AND LOWER(BTRIM(COALESCE(rod_size, ''))) <> 'dross'

        AND dispatch_info->>'dispatch_type'
            IS DISTINCT FROM 'Dispatched'

        AND dispatch_info->>'dispatch_type'
            IS DISTINCT FROM 'Order Cancel'

        AND NOT EXISTS (
          SELECT 1
          FROM jsonb_array_elements(
            CASE
              WHEN jsonb_typeof(dispatch_info->'history') = 'array'
              THEN dispatch_info->'history'
              ELSE '[]'::jsonb
            END
          ) AS h
          WHERE h->>'dispatch_type' = 'Dispatched'
        )

      GROUP BY delivery_date
      ORDER BY delivery_date;
    `;

      const { rows } = await pool.query(query, []);
      return rows;
    } catch (error) {
      throw error;
    }
  }

  async updateReceivingDetails(orderId, documents, userId, receivingKantaParchiUrl) {
    try {
      const receivingDetailsUpdate = {};
      if (documents !== undefined) {
        receivingDetailsUpdate.documents = documents;
        receivingDetailsUpdate.completion_timestamp = new Date().toISOString();
      }
      if (receivingKantaParchiUrl !== undefined) {
        receivingDetailsUpdate.receiving_kanta_parchi_url = receivingKantaParchiUrl;
      }

      // Using COALESCE to merge with existing JSON data (if any) to prevent overwriting other keys
      const query = `
        UPDATE public.sales_orders
        SET 
          receiving_details = COALESCE(receiving_details, '{}'::jsonb) || $1::jsonb,
          updated_at = NOW(),
          updated_by = $2
        WHERE id = $3
        RETURNING *;
      `;

      const values = [JSON.stringify(receivingDetailsUpdate), userId, orderId];

      const { rows } = await pool.query(query, values);

      if (rows.length === 0) {
        throw new Error("Sales order not found");
      }

      return rows[0];
    } catch (error) {
      console.error("Error in updating receiving details: ", error);
      throw error;
    }
  }

  async getPublicOrderDocuments(orderId) {
    try {
      const query = `SELECT
          id,
          vehicle_arrangement->>'all_bundles_image' AS all_bundles_image,
          vehicle_arrangement->>'driver_and_vehicle_number_image' AS driver_and_vehicle_number_image,
          vehicle_arrangement->>'driver_license_image' AS driver_license_image,
          invoice_and_dispatch->'invoices'->0->>'invoice_url' AS invoice_url
      FROM public.sales_orders
      WHERE id = $1;`;

      const result = await pool.query(query, [orderId]);
      return result.rows[0];
    } catch (error) {
      console.error("Error in getting public order documents: ", error);
      throw error;
    }
  }

  async assignToVehicleExecutive(id, userId) {
    try {
      // Get vehicle executive id
      const getVehicleExecutiveId = await pool.query(
        `SELECT id FROM users WHERE role = 'Vehicle Executive' AND department = 'Transport' LIMIT 1`
      );

      // FIX 1: Safely check if the array is empty to prevent a Node.js crash
      if (getVehicleExecutiveId.rows.length === 0) {
        throw new Error("Vehicle Executive not found");
      }

      const vehicleExecutiveId = getVehicleExecutiveId.rows[0].id;

      if (!vehicleExecutiveId) {
        throw new Error("Vehicle Executive not found");
      }

      const vehicleArrangeMentStage = ORDER_STAGES.vehicle_arrangement_stage;

      // get order details
      const orderDetails = await pool.query(
        `select client_name, quantity_mt, rod_size, delivery_date, dispatch_type from sales_orders where id = $1`,
        [id]
      );

      if (!orderDetails.rows.length) {
        throw new Error("Order not found");
      }

      const sendNotificationToVehicleExecutive = async (order_id) => {
        try {
          const notif = await createNotification(
            vehicleExecutiveId,
            `Please arrange a vehicle for Order #${order_id} (${orderDetails?.rows?.[0]?.client_name}) - Quantity: ${orderDetails?.rows?.[0]?.quantity_mt} MT.`,
            "vehicle_arrangement_request_notification"
          );
          emitToUser(vehicleExecutiveId, "new_notification", notif);

          const vehicleExecutiveUser = await pool.query(
            `SELECT email_id FROM users WHERE id = $1`,
            [vehicleExecutiveId]
          );

          const vehicleExecutiveEmail = vehicleExecutiveUser.rows[0]?.email_id;
          if (vehicleExecutiveEmail) {
            await sendMail({
              to: vehicleExecutiveEmail,
              subject: `Vehicle Assignment Request - Order ID: ${order_id}`,
              templateName: "vehicle-assignment-request-mail",
              replacements: {
                order_id,
                client_name: orderDetails.rows[0].client_name,
                quantity_mt: orderDetails.rows[0].quantity_mt,
                rod_size: orderDetails.rows[0].rod_size || "-",
                delivery_date: formatEmailDate(orderDetails.rows[0].delivery_date),
                dispatch_type: orderDetails.rows[0].dispatch_type || "-",
              },
            });
          }
        } catch (error) {
          console.log("error while sending notification to vehicle executive: ", error);
        }
      };

      // FIX 2: Correct spelling of COALESCE and assign it to the 'vehicle_arrangement' column
      const query = `
      UPDATE public.sales_orders
      SET assigned_to = $2,
          order_status = $3,
          vehicle_arrangement = COALESCE(vehicle_arrangement, '{}'::jsonb) || jsonb_build_object('assigned_to_vehicle_executive', true::boolean)
      WHERE id = $1
      RETURNING *;
      `;

      const { rows } = await pool.query(query, [id, vehicleExecutiveId, vehicleArrangeMentStage]);

      sendNotificationToVehicleExecutive(id);

      return rows[0];
    } catch (error) {
      console.error("Error in assigning to vehicle executive: ", error);
      throw error;
    }
  }

  async getVehicleExecutiveAssignedData(userId) {
    try {
      const query = `
        SELECT *
        FROM public.sales_orders
        WHERE vehicle_arrangement->>'assigned_to_vehicle_executive' = 'true'
          AND NOT (vehicle_arrangement ? 'actual_deliver_date')
          AND dispatch_info->>'dispatch_type' IS DISTINCT FROM 'Order Cancel'
        ORDER BY id DESC;
      `;
      const { rows } = await pool.query(query, []);
      return rows;
    } catch (error) {
      console.log("error in getting so generation request data: ", error);
      throw error;
    }
  }

  async getVehicleExecutiveWorkHistory(userId, page = 1, requestedPageSize = 25, search = "") {
    try {
      const requestedPage = Number(page);
      const safePage = Number.isInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
      const parsedPageSize = Number(requestedPageSize);
      const pageSize =
        Number.isInteger(parsedPageSize) && parsedPageSize >= 10 && parsedPageSize <= 100
          ? parsedPageSize
          : 25;
      const offset = (safePage - 1) * pageSize;
      const searchTerm = String(search).trim();
      const searchClause = searchTerm
        ? " AND (client_name ILIKE $1 OR sales_person_name ILIKE $1)"
        : "";
      const filterValues = searchTerm ? [`%${searchTerm}%`] : [];
      const limitParameter = filterValues.length + 1;
      const searchPredicate = searchTerm
        ? "client_name ILIKE $1 OR sales_person_name ILIKE $1"
        : "TRUE";
      const query = `
        SELECT *
        FROM public.sales_orders
        WHERE vehicle_arrangement->>'actual_deliver_date' IS NOT NULL
          AND dispatch_info->>'dispatch_type' IS DISTINCT FROM 'Order Cancel'
          ${searchClause}
        ORDER BY id DESC
        LIMIT $${limitParameter} OFFSET $${limitParameter + 1}
      `;
      const countQuery = `
      SELECT
        COUNT(*) AS total_count,
        COUNT(*) FILTER (WHERE ${searchPredicate}) AS total_items
      FROM public.sales_orders
      WHERE vehicle_arrangement->>'actual_deliver_date' IS NOT NULL
        AND dispatch_info->>'dispatch_type' IS DISTINCT FROM 'Order Cancel'
    `;
      const [countResult, ordersResult] = await Promise.all([
        pool.query(countQuery, filterValues),
        pool.query(query, [...filterValues, pageSize, offset]),
      ]);
      const totalItems = Number(countResult.rows[0]?.total_items || 0);
      return {
        orders: ordersResult.rows,
        pagination: {
          page: safePage,
          pageSize,
          totalItems,
          totalCount: Number(countResult.rows[0]?.total_count || 0),
          totalPages: Math.ceil(totalItems / pageSize),
        },
      };
    } catch (error) {
      console.log("error in getting so generation request data: ", error);
      throw error;
    }
  }

  async markAsDeliveredByTransportExecutive(id, userId, body) {
    try {
      const vehicleArrangementCompletedStage = ORDER_STAGES.vehicle_arrangement_completed_stage;

      const sendNotificationToCrm = async (order_id) => {
        try {
          const crmIdResult = await pool.query(
            `select c.crm from sales_orders so inner join customers c on so.client_name = c.company_name or so.client_name = any(c.child_companies)
          where so.id = $1`,
            [order_id]
          );

          if (crmIdResult.rows.length === 0 || crmIdResult.rows[0].crm === null) {
            throw new Error("Please Assign CRM First");
          }
          const crmId = crmIdResult.rows[0].crm;

          // Note: "vehicle_arrangement_completed_notification_to_crm" is exactly 49 characters long.
          // If your notification type column is still limited to VARCHAR(50) from the previous error,
          // this will pass, but leaves no room for future adjustments.
          const notif = await createNotification(
            crmId,
            `Vehicle has been arranged for Order ID: ${order_id}.`,
            "vehicle_arrangement_completed_notification_to_crm"
          );
          emitToUser(crmId, "new_notification", notif);
        } catch (error) {
          console.log("error while sending notification to crm: ", error);
        }
      };

      // vehicle_no,
      //   all_bundles_image,
      //   driver_and_vehicle_number_image,
      //   driver_license_image,
      // 1. Extract only the valid additional fields from the body
      const additionalVehicleData = {};
      if (body.vehicle_no) additionalVehicleData.vehicle_no = body.vehicle_no;
      if (body.all_bundles_image) additionalVehicleData.all_bundles_image = body.all_bundles_image;
      if (body.driver_and_vehicle_number_image) {
        additionalVehicleData.driver_and_vehicle_number_image =
          body.driver_and_vehicle_number_image;
      }
      if (body.driver_license_image) {
        additionalVehicleData.driver_license_image = body.driver_license_image;
      }
      if (body.empty_vehicle_image) {
        additionalVehicleData.empty_vehicle_image = body.empty_vehicle_image;
      }
      // if (body.loaded_proof_urls) additionalVehicleData.loaded_proof_urls = body.loaded_proof_urls;

      // 2. Merge actual_deliver_date with the dynamic JSON payload ($4)
      const query = `
        UPDATE public.sales_orders
        SET 
          vehicle_arrangement = COALESCE(vehicle_arrangement, '{}'::jsonb) 
            || jsonb_build_object('actual_deliver_date', NOW())
            || $4::jsonb,
          updated_at = now(),
          updated_by = $2,
          order_status = $3,
          assigned_to = (
            SELECT crm 
            FROM public.customers 
            WHERE company_name = public.sales_orders.client_name 
              OR public.sales_orders.client_name::text = ANY(child_companies)
            LIMIT 1
          )
        WHERE id = $1
        RETURNING *;
      `;

      // 3. Stringify the dynamic object so pg parses it cleanly as JSONB
      const { rows } = await pool.query(query, [
        id,
        userId,
        vehicleArrangementCompletedStage,
        JSON.stringify(additionalVehicleData),
      ]);

      sendNotificationToCrm(id);

      return rows[0];
    } catch (error) {
      console.error("Error in marking as delivered by transport executive: ", error);
      throw error;
    }
  }

  async updateBiltyDocument(id, bilty_url, userId) {
    try {
      const query = `
        UPDATE public.sales_orders
        SET vehicle_arrangement = jsonb_set(
              COALESCE(vehicle_arrangement, '{}'::jsonb),
              '{bilty_url}',
              to_jsonb($1::text),
              true
            ),
            updated_at = now(),
            updated_by = $2
        WHERE id = $3
        RETURNING *;
      `;

      const values = [bilty_url, userId, id];

      const { rows } = await pool.query(query, values);

      return rows[0];
    } catch (error) {
      console.error("Error in updating bilty document: ", error);
      throw error;
    }
  }

  async updateKantaParchiDocument(id, kanta_parchi_url, userId) {
    try {
      const query = `
        UPDATE public.sales_orders
        SET vehicle_arrangement = jsonb_set(
              COALESCE(vehicle_arrangement, '{}'::jsonb),
              '{kanta_parchi_url}',
              to_jsonb($1::text),
              true
            ),
            updated_at = now(),
            updated_by = $2
        WHERE id = $3
        RETURNING *;
      `;

      const values = [kanta_parchi_url, userId, id];

      const { rows } = await pool.query(query, values);

      return rows[0];
    } catch (error) {
      console.error("Error in updating kanta parchi document: ", error);
      throw error;
    }
  }

  async assignOrderToInvoiceExecutive(id, userId) {
    try {
      // get invoice executive id
      const getInvoiceExecutiveId = await pool.query(
        `SELECT id FROM users WHERE role = 'Invoice Executive' AND department = 'Accounts' LIMIT 1`
      );

      // FIX 1: Safely check if the array is empty to prevent a Node.js crash
      if (getInvoiceExecutiveId.rows.length === 0) {
        throw new Error("Invoice Executive not found");
      }

      const invoiceExecutiveId = getInvoiceExecutiveId.rows[0].id;

      console.log("Invoice Executive ID: ", invoiceExecutiveId);

      const invoiceGenertionStage = ORDER_STAGES.invoice_generation_stage;

      const query = `
        UPDATE public.sales_orders
        SET invoice_and_dispatch = COALESCE(invoice_and_dispatch, '{}'::jsonb) || jsonb_build_object('assign_to', $2::text),
        order_status = $3,
        assigned_to = $2::integer,
        updated_at = now(),
        updated_by = $4
        WHERE id = $1
        RETURNING *;
      `;

      const { rows } = await pool.query(query, [
        id,
        invoiceExecutiveId,
        invoiceGenertionStage,
        userId,
      ]);

      if (invoiceExecutiveId) {
        try {
          const notif = await createNotification(
            invoiceExecutiveId,
            `Order with Order ID: ${id} has been assigned to You.`,
            "order_assigned_to_invoice_executive"
          );
          emitToUser(invoiceExecutiveId, "new_notification", notif);

          const invoiceExecutiveUser = await pool.query(
            `SELECT email_id FROM users WHERE id = $1`,
            [invoiceExecutiveId]
          );

          const invoiceExecutiveEmail = invoiceExecutiveUser.rows[0]?.email_id;
          if (invoiceExecutiveEmail) {
            const orderDetails = await pool.query(
              `SELECT client_name, quantity_mt, rod_size, delivery_date, dispatch_type FROM sales_orders WHERE id = $1`,
              [id]
            );

            const order = orderDetails.rows[0];
            if (order) {
              await sendMail({
                to: invoiceExecutiveEmail,
                subject: `Order Assigned to Invoice Executive - Order ID: ${id}`,
                templateName: "invoice-assignment-request-mail",
                replacements: {
                  order_id: id,
                  client_name: order.client_name || "-",
                  quantity_mt: order.quantity_mt || "-",
                  rod_size: order.rod_size || "-",
                  delivery_date: formatEmailDate(order.delivery_date),
                  dispatch_type: order.dispatch_type || "-",
                },
              });
            }
          }
        } catch (error) {
          console.log("error in sending notification to invoice executive: ", error);
        }
      }

      return rows[0];
    } catch (error) {
      console.error("Error in assigning order to invoice executive: ", error);
      throw error;
    }
  }

  async intimationAndThankYouData(orderId, userId, payload) {
    try {
      // We update the specific order, injecting the JSON payload.
      // We keep the assign_to check for authorization and the IS NULL check
      // to prevent overwriting an already completed order.

      const completedStage = ORDER_STAGES.order_completed_stage;

      const query = `
      UPDATE public.sales_orders
      SET intimation_thankyou = $1,
      order_status = $3
      WHERE id = $2 
      RETURNING *;
    `;

      const values = [payload, orderId, completedStage];
      const { rows } = await pool.query(query, values);

      // Return the updated row, or null if no row was updated
      return rows.length ? rows[0] : null;
    } catch (error) {
      console.error("Error inserting intimation and thank you data: ", error);
      throw error;
    }
  }

  async updatePaymentInformation(id, userId, body) {
    try {
      const {
        payment_status,
        payment_status_marked_at,
        payment_done_at,
        under_one_lakh,
        is_interest_note_issue,
        interest_note_issued_on_timestamp,
        interest_note_collected_on_timestamp,
        // cn_or_dn_issue_status,
        // cn_or_dn_issue_timestamp,
        collect_interest_from_client,
      } = body;

      const saleOrderInformation = await pool.query(
        `select invoice_and_dispatch, payment_status from sales_orders where id = $1`,
        [id]
      );

      if (saleOrderInformation.rows.length === 0) {
        throw new Error("Sales order not found");
      }

      const saleOrder = saleOrderInformation.rows[0];

      // Dynamically build the payload so we only update provided fields.
      const paymentPayload = {};

      if (payment_status !== undefined) {
        paymentPayload.payment_status = payment_status;

        const interestNoteAssignStatus = saleOrder?.payment_status?.is_interest_note_issue;

        if (payment_status === true && interestNoteAssignStatus === undefined) {
          const invoiceDate = saleOrder.invoice_and_dispatch?.actual_dispatch_date;

          if (!invoiceDate) {
            const error = new Error("Invoice Date is required");
            error.statusCode = 400;
            error.isOperational = true;
            throw error;
          }

          let dueDate = new Date(invoiceDate);
          dueDate.setDate(dueDate.getDate() + 10);
          const complaintInformation = await pool.query(
            `select * from complaint_info where sale_order_id = $1`,
            [id]
          );

          const complaintStatus = complaintInformation.rows[0]?.complaint_status;
          if (complaintStatus === "Closed") {
            dueDate = new Date(complaintInformation.rows[0]?.updated_at);
            dueDate.setDate(dueDate.getDate() + 10);
          }

          if (dueDate < new Date()) {
            paymentPayload.is_interest_note_issue = true;
            paymentPayload.is_interest_note_issue_at = new Date().toISOString();

            const sendNotificationToJuniorAccountant = async (order_id) => {
              try {
                const juniorAccountantIdResult = await pool.query(
                  `select id, email_id from users where role = 'Junior Accountant' and department = 'Accounts' LIMIT 1`
                );

                const juniorAccountantId = juniorAccountantIdResult.rows[0]?.id;
                const juniorAccountantEmail = juniorAccountantIdResult.rows[0]?.email_id;

                if (!juniorAccountantId) {
                  throw new Error("Junior Accountant not found");
                }

                const notif = await createNotification(
                  juniorAccountantId,
                  `Please Issue Interest Note for Order ID: ${order_id}.`,
                  "interest_note_issue_notification_to_junior_accountant"
                );
                emitToUser(juniorAccountantId, "new_notification", notif);

                if (juniorAccountantEmail) {
                  const orderDetails = await pool.query(
                    `SELECT client_name, quantity_mt, rod_size, delivery_date, dispatch_type FROM sales_orders WHERE id = $1`,
                    [order_id]
                  );
                  const order = orderDetails.rows[0];
                  if (order) {
                    await sendMail({
                      to: juniorAccountantEmail,
                      subject: `Interest Note Issue Request - Order ID: ${order_id}`,
                      templateName: "junior-accountant-note-mail",
                      replacements: {
                        order_id,
                        client_name: order.client_name || "-",
                        quantity_mt: order.quantity_mt || "-",
                        rod_size: order.rod_size || "-",
                        delivery_date: formatEmailDate(order.delivery_date),
                        dispatch_type: order.dispatch_type || "-",
                        note_type: "Interest Note",
                        message: `Please Issue Interest Note for Order ID: ${order_id}.`,
                      },
                    });
                  }
                }
              } catch (error) {
                console.log("error while sending notification to junior accountant: ", error);
              }
            };

            sendNotificationToJuniorAccountant(id);
          }
        }
      }
      if (payment_status_marked_at !== undefined) {
        paymentPayload.payment_status_marked_at = payment_status_marked_at;
      }
      if (payment_done_at !== undefined) {
        paymentPayload.payment_done_at = payment_done_at;
      }
      if (under_one_lakh !== undefined) {
        paymentPayload.under_one_lakh = under_one_lakh;
      }
      if (is_interest_note_issue !== undefined) {
        // paymentPayload.is_interest_note_issue = is_interest_note_issue;
        // const sendNotificationToJuniorAccountant = async (order_id) => {
        //   try {
        //     const juniorAccountantIdResult = await pool.query(
        //       `select id from users where role = 'Junior Accountant' and department = 'Accounts'`,
        //     );
        //     const juniorAccountantId = juniorAccountantIdResult.rows[0].id;
        //     if (!juniorAccountantId) {
        //       throw new Error("Junior Accountant not found");
        //     }
        //     const notif = await createNotification(
        //       juniorAccountantId,
        //       `Please Issue Interest Note for Order ID: ${order_id}.`,
        //       "interest_note_issue_notification_to_junior_accountant",
        //     );
        //     emitToUser(juniorAccountantId, "new_notification", notif);
        //   } catch (error) {
        //     console.log(
        //       "error while sending notification to junior accountant: ",
        //       error,
        //     );
        //   }
        // };
        // if (is_interest_note_issue === true) {
        //   sendNotificationToJuniorAccountant(id);
        // }
      }
      if (interest_note_issued_on_timestamp !== undefined) {
        paymentPayload.interest_note_issued_on_timestamp = interest_note_issued_on_timestamp;

        const sendNotificationToCrm = async (order_id) => {
          try {
            const crmIdResult = await pool.query(
              `select c.crm from sales_orders so inner join customers c on so.client_name = c.company_name or so.client_name = any(c.child_companies)
          where so.id = $1`,
              [order_id]
            );

            if (crmIdResult.rows.length === 0 || crmIdResult.rows[0].crm === null) {
              throw new Error("Please Assign CRM First");
            }
            const crmId = crmIdResult.rows[0].crm;

            const notif = await createNotification(
              crmId,
              `Interest Note Work has been completed for Order ID: ${id}.`,
              "interest_note_issue_completed_notification_to_crm"
            );
            emitToUser(crmId, "new_notification", notif);
          } catch (error) {
            console.log("error while sending notification to crm: ", error);
          }
        };
        sendNotificationToCrm(id);
      }
      if (interest_note_collected_on_timestamp !== undefined) {
        paymentPayload.interest_note_collected_on_timestamp = interest_note_collected_on_timestamp;
      }

      if (collect_interest_from_client !== undefined) {
        paymentPayload.collect_interest_from_client = collect_interest_from_client;
      }

      // if (cn_or_dn_issue_status !== undefined) {
      //   paymentPayload.cn_or_dn_issue_status = cn_or_dn_issue_status;
      // }
      // if (cn_or_dn_issue_timestamp !== undefined) {
      //   paymentPayload.cn_or_dn_issue_timestamp = cn_or_dn_issue_timestamp;
      // }

      // Optional: Prevent database call if payload is empty
      if (Object.keys(paymentPayload).length === 0) {
        throw new Error("No valid payment fields provided for update.");
      }

      const query = `
        UPDATE public.sales_orders
        SET payment_status = COALESCE(payment_status, '{}'::jsonb) || $2::jsonb,
            updated_at = now(),
            updated_by = $1
        WHERE id = $3
        RETURNING *;
      `;

      const values = [userId, JSON.stringify(paymentPayload), id];

      const { rows } = await pool.query(query, values);
      return rows[0];
    } catch (error) {
      console.error("Error in updating payment information: ", error);
      throw error;
    }
  }

  async updateDeliveryAndWeightInformation(id, userId, body) {
    try {
      const {
        actual_delivery_timestamp,
        delivery_status,
        weight_difference_in_kg,
        settlement,
        cn_or_dn_issue_status,
        cn_or_dn_issue_timestamp,
        quality_confirmation_status,
        quality_confirmation_timestamp,
      } = body;

      // Dynamically build the payload so we only update provided fields.
      // This prevents overwriting existing data with nulls during partial updates.
      const deliveryPayload = {};

      if (actual_delivery_timestamp !== undefined) {
        deliveryPayload.actual_delivery_timestamp = actual_delivery_timestamp;
      }
      if (delivery_status !== undefined) {
        deliveryPayload.delivery_status = delivery_status;
      }
      if (weight_difference_in_kg !== undefined) {
        // Map the input variable to the specific DB column key and ensure it's a float
        deliveryPayload.weight_difference_in_kg = parseFloat(weight_difference_in_kg);
      }
      if (settlement !== undefined) {
        deliveryPayload.settlement = settlement;

        const sendNotificationToJuniorAccountant = async (order_id) => {
          try {
            const juniorAccountantIdResult = await pool.query(
              `select id, email_id from users where role = 'Junior Accountant' and department = 'Accounts' LIMIT 1`
            );

            const juniorAccountantId = juniorAccountantIdResult.rows[0]?.id;
            const juniorAccountantEmail = juniorAccountantIdResult.rows[0]?.email_id;

            if (!juniorAccountantId) {
              throw new Error("Junior Accountant not found");
            }

            const notif = await createNotification(
              juniorAccountantId,
              `Please Create ${settlement === "CN Issue" ? "Credit" : "Debit"} Note for Order ID: ${order_id}.`,
              "cn_dn_issue_notification_to_junior_accountant"
            );
            emitToUser(juniorAccountantId, "new_notification", notif);

            if (juniorAccountantEmail) {
              const orderDetails = await pool.query(
                `SELECT client_name, quantity_mt, rod_size, delivery_date, dispatch_type FROM sales_orders WHERE id = $1`,
                [order_id]
              );
              const order = orderDetails.rows[0];
              if (order) {
                await sendMail({
                  to: juniorAccountantEmail,
                  subject: `${settlement === "CN Issue" ? "Credit" : "Debit"} Note Creation Request - Order ID: ${order_id}`,
                  templateName: "junior-accountant-note-mail",
                  replacements: {
                    order_id,
                    client_name: order.client_name || "-",
                    quantity_mt: order.quantity_mt || "-",
                    rod_size: order.rod_size || "-",
                    delivery_date: formatEmailDate(order.delivery_date),
                    dispatch_type: order.dispatch_type || "-",
                    note_type: settlement === "CN Issue" ? "Credit Note" : "Debit Note",
                    message: `Please Create ${settlement === "CN Issue" ? "Credit" : "Debit"} Note for Order ID: ${order_id}.`,
                  },
                });
              }
            }
          } catch (error) {
            console.log("error while sending notification to junior accountant: ", error);
          }
        };

        if (settlement === "CN Issue" || settlement === "DN Issue") {
          sendNotificationToJuniorAccountant(id);
        }
      }
      if (cn_or_dn_issue_status !== undefined) {
        deliveryPayload.cn_or_dn_issue_status = cn_or_dn_issue_status;

        const sendNotificationToCrm = async (order_id) => {
          try {
            const crmIdResult = await pool.query(
              `select c.crm from sales_orders so inner join customers c on so.client_name = c.company_name or so.client_name = any(c.child_companies)
          where so.id = $1`,
              [order_id]
            );

            if (crmIdResult.rows.length === 0 || crmIdResult.rows[0].crm === null) {
              throw new Error("Please Assign CRM First");
            }
            const crmId = crmIdResult.rows[0].crm;

            const notif = await createNotification(
              crmId,
              `CN/DN has been issued for Order ID: ${order_id}.`,
              "cn_dn_issue_completed_notification_to_crm"
            );
            emitToUser(crmId, "new_notification", notif);
          } catch (error) {
            console.log("error while sending notification to crm: ", error);
          }
        };

        if (cn_or_dn_issue_status === true) {
          sendNotificationToCrm(id);
        }
      }
      if (cn_or_dn_issue_timestamp !== undefined) {
        deliveryPayload.cn_or_dn_issue_timestamp = cn_or_dn_issue_timestamp;
      }

      if (quality_confirmation_status !== undefined) {
        deliveryPayload.quality_confirmation_status = quality_confirmation_status;

        // If quality confirmation is true, push data to overdue_summary_report
        if (true) {
          // 1. Fetch the necessary invoice and client data from sales_orders
          const fetchOrderQuery = `SELECT client_name, invoice_and_dispatch, dispatch_type FROM public.sales_orders WHERE id = $1`;
          const fetchResult = await pool.query(fetchOrderQuery, [id]);

          if (fetchResult.rows.length > 0) {
            const orderData = fetchResult.rows[0];
            const clientName = orderData.client_name;
            const invoiceAndDispatch = orderData.invoice_and_dispatch || {};
            const invoices = invoiceAndDispatch.invoices || [];
            const totalInvoiceAmount = invoiceAndDispatch.total_invoice_amount || null;
            const actualDispatchDate = invoiceAndDispatch.actual_dispatch_date || null;

            // Ensure an invoice actually exists before trying to insert
            const isAdvanceDispatch =
              String(orderData.dispatch_type || "")
                .trim()
                .toLowerCase() === "advance";

            if (isAdvanceDispatch) {
              console.log(`Skipping overdue summary insertion for Advance order ${id}.`);
            } else if (invoices.length > 0) {
              const invoiceDate = invoices[0].dispatch_timestamp || null;
              const invoiceNo = invoices[0].invoice || null;
              const invoiceUrl = invoices[0].invoice_url || null;

              // 2. Check if the record already exists for this sale_order_id
              const checkDuplicateQuery = `SELECT 1 FROM public.overdue_summary_report WHERE sale_order_id = $1 LIMIT 1`;
              const duplicateCheckResult = await pool.query(checkDuplicateQuery, [id]);

              if (duplicateCheckResult.rows.length > 0) {
                console.log(
                  `Overdue summary report already exists for Order ID: ${id}. Skipping insertion.`
                );
              } else {
                // 3. Insert into overdue_summary_report if not already present
                const insertOverdueQuery = `
                  INSERT INTO public.overdue_summary_report (
                    sale_order_id, 
                    invoice_date, 
                    invoice_no, 
                    client_name,
                    balance,
                    invoice_url
                  ) 
                  VALUES ($1, $2, $3, $4, $5, $6)
                `;

                await pool.query(insertOverdueQuery, [
                  id,
                  actualDispatchDate,
                  invoiceNo,
                  clientName,
                  totalInvoiceAmount,
                  invoiceUrl,
                ]);
                console.log(
                  `Successfully inserted into overdue_summary_report for Order ID: ${id}`
                );
              }
            } else {
              console.log(
                `No invoice found in invoice_and_dispatch for Order ID: ${id}. Skipping overdue summary report insertion.`
              );
            }
          }
        }
      }

      if (quality_confirmation_timestamp !== undefined) {
        deliveryPayload.quality_confirmation_timestamp = quality_confirmation_timestamp;
      }

      const query = `
        UPDATE public.sales_orders
        SET delivery_and_weight = COALESCE(delivery_and_weight, '{}'::jsonb) || $2::jsonb,
            updated_at = now(),
            updated_by = $1
        WHERE id = $3
        RETURNING *;
      `;

      const values = [userId, JSON.stringify(deliveryPayload), id];

      const { rows } = await pool.query(query, values);

      const notificationFields = [
        "actual_delivery_timestamp",
        "delivery_status",
        "weight_difference_in_kg",
        "settlement",
        "quality_confirmation_status",
        "quality_confirmation_timestamp",
      ];

      const hasRelevantChanges = notificationFields.some(
        (field) => deliveryPayload[field] !== undefined
      );

      if (rows.length > 0 && hasRelevantChanges) {
        const savedSettlement = rows[0].delivery_and_weight?.settlement;

        const settlementLabel =
          savedSettlement === "order cancel" ? "Order Cancel" : savedSettlement || "Not set";

        await sendNotificationToAccountsTeam(
          id,
          `Delivery, weight or settlement updated for Order ID: ${id}. Selected Settlement: ${settlementLabel}.`,
          "delivery_weight_quality_updated_notification_to_accounts"
        );
      }
      return rows.length ? rows[0] : null;
    } catch (error) {
      console.error("error in updating delivery and weight information: ", error);
      throw error;
    }
  }

  async addRemarksToOrder(orderId, data, userId) {
    try {
      const { remark } = data;

      if (!remark?.trim()) {
        throw new Error("Remark is required");
      }

      const { rows } = await pool.query(
        `
      SELECT remarks
      FROM sales_orders
      WHERE id = $1
      `,
        [orderId]
      );

      if (!rows.length) {
        throw new Error("Sales order not found");
      }

      const remarks = rows[0].remarks || [];

      remarks.push({
        id: crypto.randomUUID(),
        remark,
        created_at: new Date().toISOString(),
        created_by: userId,
        updated_at: null,
      });

      await pool.query(
        `
      UPDATE sales_orders
      SET remarks = $1,
          updated_by = $2,
          updated_at = NOW()
      WHERE id = $3
      `,
        [JSON.stringify(remarks), userId, orderId]
      );

      return remarks;
    } catch (error) {
      console.error("Error in addRemarksToOrder:", error);
      throw error;
    }
  }

  async getRemarksForOrder(orderId) {
    try {
      const { rows } = await pool.query(
        `
      SELECT remarks
      FROM sales_orders
      WHERE id = $1
      `,
        [orderId]
      );

      if (!rows.length) {
        throw new Error("Sales order not found");
      }

      return rows[0].remarks || [];
    } catch (error) {
      console.error("Error in getRemarksForOrder:", error);
      throw error;
    }
  }

  async updateRemarksForOrder(orderId, remarkId, data, userId) {
    try {
      const { remark } = data;

      if (!remark?.trim()) {
        throw new Error("Remark is required");
      }

      const { rows } = await pool.query(
        `
      SELECT remarks
      FROM sales_orders
      WHERE id = $1
      `,
        [orderId]
      );

      if (!rows.length) {
        throw new Error("Sales order not found");
      }

      const remarks = rows[0].remarks || [];

      const index = remarks.findIndex((r) => r.id === remarkId);

      if (index === -1) {
        throw new Error("Remark not found");
      }

      remarks[index] = {
        ...remarks[index],
        remark,
        updated_at: new Date().toISOString(),
      };

      await pool.query(
        `
      UPDATE sales_orders
      SET remarks = $1,
          updated_by = $2,
          updated_at = NOW()
      WHERE id = $3
      `,
        [JSON.stringify(remarks), userId, orderId]
      );

      return remarks[index];
    } catch (error) {
      console.error("Error in updateRemarksForOrder:", error);
      throw error;
    }
  }

  async deleteRemarksForOrder(orderId, remarkId, userId) {
    try {
      const { rows } = await pool.query(
        `
      SELECT remarks
      FROM sales_orders
      WHERE id = $1
      `,
        [orderId]
      );

      if (!rows.length) {
        throw new Error("Sales order not found");
      }

      let remarks = rows[0].remarks || [];

      const exists = remarks.some((r) => r.id === remarkId);

      if (!exists) {
        throw new Error("Remark not found");
      }

      remarks = remarks.filter((r) => r.id !== remarkId);

      await pool.query(
        `
      UPDATE sales_orders
      SET remarks = $1,
          updated_by = $2,
          updated_at = NOW()
      WHERE id = $3
      `,
        [JSON.stringify(remarks), userId, orderId]
      );

      return remarks;
    } catch (error) {
      console.error("Error in deleteRemarksForOrder:", error);
      throw error;
    }
  }

  async getSpecificSaleOrderInformation(userId, id) {
    try {
      const query = `
        SELECT * FROM public.sales_orders
        WHERE id = $1
      `;

      const { rows } = await pool.query(query, [id]);

      return rows;
    } catch (error) {
      console.error("Error in getSpecificSaleOrderInformation:", error);
      throw error;
    }
  }

  async splitOrderIntoMultipleOrders(order_id, previous_information, userId) {
    try {
      // Construct the JSON object for the order_split_related column
      const orderSplitRelatedData = {
        is_slitted: true,
        splitted_at: new Date().toISOString(), // Standardizes 'now()' to an ISO string for JSON
        // previous_information: previous_information
      };

      const orderStatus = ORDER_STAGES.order_splitted;

      const query = `
        UPDATE public.sales_orders
        SET order_split_related = $1,
            updated_by = $2,
            updated_at = NOW(),
            order_status = $3
        WHERE id = $4
        RETURNING *;
      `;

      // JSON.stringify is used to safely map the JS object to the JSONB column
      const { rows } = await pool.query(query, [
        JSON.stringify(orderSplitRelatedData),
        userId,
        orderStatus,
        order_id,
      ]);

      if (!rows.length) {
        throw new Error("Sales order not found");
      }

      return rows[0];
    } catch (error) {
      console.error("Error in splitOrderIntoMultipleOrders:", error);
      throw error;
    }
  }

  async getInvoiceGenerationRequestData(userId, includeAllInvoiceExecutives = false) {
    try {
      const assignmentFilter = includeAllInvoiceExecutives
        ? `EXISTS (
            SELECT 1
            FROM public.users invoice_user
            WHERE invoice_user.id::text = so.invoice_and_dispatch->>'assign_to'
              AND invoice_user.role = 'Invoice Executive'
              AND invoice_user.department = 'Accounts'
          )`
        : "so.invoice_and_dispatch->>'assign_to' = $1";
      const query = `
      SELECT so.* FROM public.sales_orders so
      WHERE ${assignmentFilter}
        AND so.invoice_and_dispatch->>'invoice_completed_at' IS NULL
      ORDER BY so.id DESC
    `;
      const { rows } = await pool.query(query, includeAllInvoiceExecutives ? [] : [userId]);
      return rows;
    } catch (error) {
      console.error("Error in getting invoice generation request data: ", error);
      throw error;
    }
  }

  // async getOrderPdfs(id) {
  //   const query = "SELECT * FROM public.sales_orders WHERE id = $1";
  //   const { rows } = await pool.query(query, [id]);

  //   if (rows.length === 0) return null;

  //   // const { rows: complaints } = await pool.query(
  //   //   `SELECT documents, visit_action_related FROM public.complaint_info WHERE sale_order_id = $1`,
  //   //   [id]
  //   // );
  //   const order = rows[0];
  //   const documents = [
  //     ["SO", order.sale_order_generation?.document_url],
  //     ...(order.invoice_and_dispatch?.invoices || []).map((invoice) => [
  //       `Invoice ${invoice.invoice || ""}`.trim(),
  //       invoice.invoice_url,
  //     ]),
  //     ["PO", order.po_related?.po_url],
  //     ["CN/DN", order.delivery_and_weight?.cn_dn_document_url],
  //     ...[
  //       ["Bilty", "bilty_url"],
  //       ["Bundles image", "all_bundles_image"],
  //       ["Driver/vehicle image", "driver_and_vehicle_number_image"],
  //       ["Driver license", "driver_license_image"],
  //     ].map(([title, field]) => [title, order.vehicle_arrangement?.[field]]),
  //     ["Receiving document", order.receiving_details?.documents],
  //     ["Intimation screenshot", order.intimation_thankyou?.screenshot_url],
  //     // ...complaints.flatMap(({ documents, visit_action_related }, index) => [
  //     //   [`Complaint ${index + 1}`, documents],
  //     //   [`Complaint visit ${index + 1}`, visit_action_related?.documents],
  //     // ]),
  //   ];

  //   const grouped = new Map();
  //   const seenUrls = new Set();
  //   const addDocument = (title, value) => {
  //     if (Array.isArray(value)) {
  //       value.forEach((item) => addDocument(title, item));
  //       return;
  //     }

  //     const url = typeof value === "string" ? value : value?.url;
  //     if (typeof url !== "string" || !/^https?:\/\//i.test(url) || seenUrls.has(url)) return;

  //     seenUrls.add(url);
  //     if (!grouped.has(title)) grouped.set(title, []);
  //     grouped.get(title).push(url);
  //   };

  //   documents.forEach(([title, value]) => addDocument(title, value));
  //   return [...grouped].map(([title, urls]) =>
  //     urls.length === 1 ? { title, url: urls[0] } : { title, urls }
  //   );
  // }

  async getOrderPdfs(id) {
    const query = "SELECT * FROM public.sales_orders WHERE id = $1";
    const { rows } = await pool.query(query, [id]);
    if (rows.length === 0) return null;

    const order = rows[0];

    const documents = [
      ["SO Document", order.sale_order_generation?.document_url],
      ...(order.invoice_and_dispatch?.invoices || []).map((invoice) => [
        `Invoice ${invoice.invoice || ""}`.trim(),
        invoice.invoice_url,
      ]),
      ["PO Document", order.po_related?.po_url],
      [
        order.delivery_and_weight?.settlement === "CN Issue" ? "Credit Note" : "Debit Note",
        order.delivery_and_weight?.cn_dn_document_url,
      ],
      ["Bilty Document", order.vehicle_arrangement?.bilty_url],
      ["All Bundles Image", order.vehicle_arrangement?.all_bundles_image],
      ["Driver & Vehicle Number Image", order.vehicle_arrangement?.driver_and_vehicle_number_image],
      ["Driver license Image", order.vehicle_arrangement?.driver_license_image],
      ["Receiving Document", order.receiving_details?.documents],
      ["Receiving Kanta Parchi", order.receiving_details?.receiving_kanta_parchi_url],
      ["Intimation Proof", order.intimation_thankyou?.screenshot_url],
      ["Kanta Parchi Document", order.vehicle_arrangement?.kanta_parchi_url],
    ];

    return documents
      .filter(([title, url]) => url)
      .map(([title, url]) => ({
        title,
        url,
      }));
  }

  // Sending pending work report at eod
  async sendDailyPendingWorkReport(recipientEmailOverride = null) {
    try {
      // 1. Fetch report recipients
      let recipients = [];

      if (process.env.COMPANY_NAME === "Vinayak Enterprises") {
        // recipients.push(
        //   {
        //     email_id: "soumya@vinayak-enterprises.com",
        //     username: "Soumya",
        //     role: "Management",
        //   },
        //   {
        //     email_id: "ea@vinayak-enterprises.com",
        //     username: "Versha",
        //     role: "Executive Assistant",
        //   }
        // );
      } else if (process.env.COMPANY_NAME === "Mittalu Pvt Ltd") {
        // Send mail from Mittalu DB
        recipients.push(
          {
            email_id: "om.soumya@mitt-alu.com",
            username: "Soumya",
            role: "Management",
          },
          {
            email_id: "ea@mitt-alu.com",
            username: "Versha",
            role: "Executive Assistant",
          }
        );
      }

      if (recipients.length === 0) {
        console.log("No Admin or Executive Assistant found. Skipping email.");
        return;
      }

      // 2. Fetch pending work for Vehicle Executive (Vikas)
      const pendingVikasOrders = await pool.query(`
      SELECT
      id,
      client_name,
      quantity_mt,
      rod_size,
      delivery_date,
      vehicle_arrangement,
      order_status
      FROM public.sales_orders
      WHERE vehicle_arrangement @> '{"assigned_to_vehicle_executive": true}'::jsonb
        AND NOT (vehicle_arrangement ? 'actual_deliver_date')
        AND dispatch_info->>'dispatch_type' IS DISTINCT FROM 'Order Cancel'
        AND delivery_date IS NOT NULL
        AND created_at >= NOW() - INTERVAL '10 days'
      ORDER BY id ASC;
    `);

      // 3. Fetch pending work for Invoice Executive (Gagan): Invoice, Bilty, Kanta Parchi
      const pendingGaganOrders = await pool.query(`
      SELECT
          so.id AS sale_order_id,
          so.client_name,
          so.delivery_date,

          ARRAY_REMOVE(
              ARRAY[
                  CASE WHEN inv.has_pending_invoice THEN 'Invoice' END,
                  CASE WHEN NULLIF(TRIM(so.vehicle_arrangement->>'bilty_url'), '') IS NULL
                      THEN 'Bilty' END,
                  CASE WHEN NULLIF(TRIM(so.vehicle_arrangement->>'kanta_parchi_url'), '') IS NULL
                      THEN 'Kanta Parchi' END
              ],
              NULL
          ) AS pending_documents,

          inv.invoice_numbers

      FROM public.sales_orders so

      CROSS JOIN LATERAL (
          SELECT
              COALESCE(
                  BOOL_OR(
                      NULLIF(TRIM(invoice->>'invoice'), '') IS NOT NULL
                      AND NULLIF(TRIM(invoice->>'invoice_url'), '') IS NULL
                  ),
                  FALSE
              ) AS has_pending_invoice,

              ARRAY_AGG(invoice->>'invoice') FILTER (
                  WHERE NULLIF(TRIM(invoice->>'invoice'), '') IS NOT NULL
              ) AS invoice_numbers

          FROM jsonb_array_elements(
              CASE
                  WHEN jsonb_typeof(so.invoice_and_dispatch->'invoices') = 'array'
                  THEN so.invoice_and_dispatch->'invoices'
                  ELSE '[]'::jsonb
              END
          ) AS invoice
      ) inv

      WHERE
          -- Exclude cancelled orders
          so.dispatch_info->>'dispatch_type' IS DISTINCT FROM 'Order Cancel'

          -- Require delivery date and actual delivery date
          AND so.delivery_date IS NOT NULL
          AND NULLIF(TRIM(so.vehicle_arrangement->>'actual_deliver_date'), '') IS NOT NULL

          -- Orders created within the last 10 days
          AND so.created_at >= NOW() - INTERVAL '10 days'
          AND so.created_at <= NOW()

          -- At least one pending document
          AND (
              inv.has_pending_invoice
              OR NULLIF(TRIM(so.vehicle_arrangement->>'bilty_url'), '') IS NULL
              OR NULLIF(TRIM(so.vehicle_arrangement->>'kanta_parchi_url'), '') IS NULL
          )

      ORDER BY so.id ASC;
    `);

      // 4. Fetch pending work for CRM Executive (Intimation, Receiving Proof, Delivery & Weight & Quality)
      const pendingCrmOrders = await pool.query(`
        SELECT
        so.id,
        so.client_name,
        so.delivery_date,
        so.invoice_and_dispatch,
        so.intimation_thankyou,
        so.receiving_details,
        so.delivery_and_weight

    FROM public.sales_orders so

    WHERE
        -- Invoice completion or actual dispatch must exist
        (
            so.invoice_and_dispatch ? 'invoice_completed_at'
            OR so.invoice_and_dispatch ? 'actual_dispatch_date'
        )

        -- Orders created within the last 10 days
        AND so.created_at >= NOW() - INTERVAL '10 days'
        AND so.created_at <= NOW()

        AND (
            -- A. Intimation pending
            (
                NULLIF(TRIM(so.invoice_and_dispatch->>'invoice_completed_at'), '') IS NOT NULL
                AND NULLIF(TRIM(so.intimation_thankyou->>'completed_at'), '') IS NULL
            )

            OR

            -- B. Receiving Proof pending
            (
                NULLIF(TRIM(so.invoice_and_dispatch->>'invoice_completed_at'), '') IS NOT NULL
                AND NULLIF(TRIM(so.receiving_details->>'completion_timestamp'), '') IS NULL
            )

            OR

            -- C. Delivery & Weight & Quality pending
            (
                NULLIF(TRIM(so.delivery_and_weight->>'actual_delivery_timestamp'), '') IS NULL
                AND NULLIF(TRIM(so.delivery_and_weight->>'actual_delivery_date'), '') IS NULL
                AND COALESCE(
                    NULLIF(TRIM(so.delivery_and_weight->>'delivery_status'), ''),
                    ''
                ) <> 'Delivered'
            )
        )

    ORDER BY so.id ASC;
      `);

      // 5. Reference date and time
      const now = new Date();
      const reportDateStr = emailDateFormatter.format(now);

      // 6. Process Vehicle Executive tasks: ONLY LATE orders (current time > planned delivery cutoff in working calendar)
      const vikasItems = [];
      for (const order of pendingVikasOrders.rows) {
        const delay = getVehicleWorkingDelay(order.delivery_date, now);
        // Exclude orders that are pending but within limit / not late
        if (!delay.isOverdue) continue;

        vikasItems.push({
          id: order.id,
          client_name: order.client_name || "-",
          quantity_mt: order.quantity_mt ? `${order.quantity_mt} MT` : "-",
          rod_size: order.rod_size || "-",
          delivery_date: order.delivery_date
            ? dateFormatter.format(new Date(order.delivery_date))
            : "-",
          planned_date: delay.plannedDate,
          isOverdue: true,
          delayText: delay.delayText,
        });
      }

      // 7. Process Invoice Executive tasks: ONLY LATE orders (current time > planned delivery cutoff at 18:00 IST in working hours)
      const gaganItems = [];
      for (const order of pendingGaganOrders.rows) {
        const plannedTarget = getPlannedDeliveryTargetDate(order.delivery_date);
        if (!plannedTarget) continue;

        const diffHours = getWorkingHoursDiff(plannedTarget, now);
        // Exclude orders that are pending but not yet late
        if (diffHours === null || diffHours <= 0) continue;

        const pendingDocs = Array.isArray(order.pending_documents) ? order.pending_documents : [];
        const invoiceNums = Array.isArray(order.invoice_numbers)
          ? order.invoice_numbers.filter(Boolean)
          : [];

        const isInvoiceMissing = pendingDocs.includes("Invoice") || invoiceNums.length === 0;
        const isInvoicePresent = !isInvoiceMissing;

        const isKantaParchiMissing = pendingDocs.includes("Kanta Parchi");
        const isKantaParchiPresent = !isKantaParchiMissing;

        const isBiltyMissing = pendingDocs.includes("Bilty");
        const isBiltyPresent = !isBiltyMissing;

        const invoiceNumStr = invoiceNums.length > 0 ? invoiceNums.join(", ") : "-";

        gaganItems.push({
          id: order.sale_order_id,
          client_name: order.client_name || "-",
          invoice_number: invoiceNumStr,
          isInvoicePresent,
          isKantaParchiPresent,
          isBiltyPresent,
        });
      }

      // 8. Process CRM Executive tasks: ONLY include orders with AT LEAST ONE LATE task
      const crmItems = [];

      for (const order of pendingCrmOrders.rows) {
        const invoiceCompletedAt = order.invoice_and_dispatch?.invoice_completed_at;
        const dispatchDate = order.invoice_and_dispatch?.actual_dispatch_date;
        const intimationCompletedAt = order.intimation_thankyou?.completed_at;

        // A. Intimation & Thank you (invoice_completed_at + 17 working hours)
        const isIntimationCompleted = !!(
          order.intimation_thankyou?.completed_at &&
          String(order.intimation_thankyou.completed_at).trim() !== ""
        );

        let intimationStatus = { state: "pending" };
        if (isIntimationCompleted) {
          intimationStatus = { state: "completed" };
        } else if (invoiceCompletedAt) {
          const plannedIntimation = getPlannedIntimationDate(invoiceCompletedAt);
          if (plannedIntimation) {
            const delayText = formatWorkingDelay(plannedIntimation, now);
            if (delayText) {
              intimationStatus = { state: "overdue", delayText };
            } else {
              intimationStatus = { state: "within_limit" };
            }
          }
        }

        // B. Receiving Proof (intimation_completed_at + 9 working hours / fallback invoice + 26h)
        const isReceivingCompleted = !!(
          order.receiving_details?.completion_timestamp &&
          String(order.receiving_details.completion_timestamp).trim() !== ""
        );

        let receivingStatus = { state: "pending" };
        if (isReceivingCompleted) {
          receivingStatus = { state: "completed" };
        } else {
          const plannedReceiving = getPlannedReceivingDate(
            intimationCompletedAt,
            invoiceCompletedAt
          );
          if (plannedReceiving) {
            const delayText = formatWorkingDelay(plannedReceiving, now);
            if (delayText) {
              receivingStatus = { state: "overdue", delayText };
            } else {
              receivingStatus = { state: "within_limit" };
            }
          }
        }

        // C. Delivery & Weight & Quality (actual_dispatch_date + 9 working hours, fallback invoiceCompletedAt)
        const isDeliveryWeightCompleted = !!(
          order.delivery_and_weight?.actual_delivery_timestamp ||
          order.delivery_and_weight?.actual_delivery_date ||
          order.delivery_and_weight?.delivery_status === "Delivered"
        );

        let deliveryStatus = { state: "pending" };
        if (isDeliveryWeightCompleted) {
          deliveryStatus = { state: "completed" };
        } else {
          const deliveryBaseDate = dispatchDate || invoiceCompletedAt;
          if (deliveryBaseDate) {
            const plannedDeliveryWeight = getPlannedDeliveryAndWeightDate(deliveryBaseDate);
            if (plannedDeliveryWeight) {
              const delayText = formatWorkingDelay(plannedDeliveryWeight, now);
              if (delayText) {
                deliveryStatus = { state: "overdue", delayText };
              } else {
                deliveryStatus = { state: "within_limit" };
              }
            }
          }
        }

        // Only include order if it has at least one overdue/late task
        if (
          intimationStatus.state === "overdue" ||
          receivingStatus.state === "overdue" ||
          deliveryStatus.state === "overdue"
        ) {
          crmItems.push({
            id: order.id,
            client_name: order.client_name || "-",
            intimation: intimationStatus,
            receiving: receivingStatus,
            delivery: deliveryStatus,
          });
        }
      }

      const totalPending = vikasItems.length + gaganItems.length + crmItems.length;

      // 9. Unified Checklist Badge Renderer (for Invoice Executive & CRM Executive)
      const renderChecklistBadge = (item) => {
        if (item === true || item?.state === "completed" || item?.isCompleted) {
          return `<span style="display: inline-block; padding: 2px 8px; border-radius: 4px; font-size: 13px; font-weight: 700; background-color: #dcfce7; color: #166534; border: 1px solid #bbf7d0;">✓</span>`;
        }
        if (item === false || item?.state === "overdue" || item?.isOverdue) {
          const delayDiv = item?.delayText
            ? `<div style="font-size: 10px; color: #dc2626; font-weight: 600; margin-top: 3px; white-space: nowrap;">${item.delayText}</div>`
            : "";
          return `
            <span style="display: inline-block; padding: 2px 8px; border-radius: 4px; font-size: 13px; font-weight: 700; background-color: #fee2e2; color: #991b1b; border: 1px solid #fecaca;">✗</span>
            ${delayDiv}
          `;
        }
        if (item === "within_limit" || item?.state === "within_limit" || item?.isWithinLimit) {
          return `<span style="display: inline-block; padding: 2px 7px; border-radius: 4px; font-size: 11px; font-weight: 600; background-color: #dcfce7; color: #166534; border: 1px solid #bbf7d0; white-space: nowrap;">Within Limit</span>`;
        }
        return `<span style="color: #94a3b8; font-weight: 600;">-</span>`;
      };

      // Status badge for Vehicle Executive
      const getStatusBadge = (item) => `
      <span style="
        display: inline-block;
        padding: 3px 8px;
        border-radius: 4px;
        font-size: 11px;
        font-weight: 600;
        ${
          item.isOverdue
            ? "background-color: #fee2e2; color: #991b1b; border: 1px solid #fecaca;"
            : "background-color: #dcfce7; color: #166534; border: 1px solid #bbf7d0;"
        }
      ">
        ${item.delayText}
      </span>
    `;

      // 10. Generate Vehicle Executive HTML rows
      const vikasRowsHtml =
        vikasItems.length === 0
          ? `
          <tr>
            <td colspan="5" style="
              padding: 16px;
              text-align: center;
              color: #16a34a;
              background-color: #f0fdf4;
              font-weight: 500;
            ">
              ✓ No late tasks for Vehicle Executive (Vikas Kr). All work completed or on schedule.
            </td>
          </tr>
        `
          : vikasItems
              .map(
                (item) => `
                <tr style="border-bottom: 1px solid #e2e8f0;">
                  <td style="padding: 10px 12px; font-weight: 600; color: #1e293b;">#${item.id}</td>
                  <td style="padding: 10px 12px; color: #334155;">${item.client_name}</td>
                  <td style="padding: 10px 12px; color: #334155;">${item.quantity_mt}</td>
                  <td style="padding: 10px 12px; color: #334155;">${item.planned_date}</td>
                  <td style="padding: 10px 12px;">${getStatusBadge(item)}</td>
                </tr>
              `
              )
              .join("");

      // 11. Generate Invoice Executive HTML rows (Checklist: Order ID, Invoice No, Invoice PDF, Kanta Parchi, Bilty)
      const gaganRowsHtml =
        gaganItems.length === 0
          ? `
          <tr>
            <td colspan="5" style="
              padding: 16px;
              text-align: center;
              color: #16a34a;
              background-color: #f0fdf4;
              font-weight: 500;
            ">
              ✓ No late documents for Invoice Executive (Gagan Sharma). All Invoices, Kanta Parchi, and Bilty uploaded or on schedule.
            </td>
          </tr>
        `
          : gaganItems
              .map(
                (item) => `
                <tr style="border-bottom: 1px solid #e2e8f0;">
                  <td style="padding: 10px 12px; font-weight: 600; color: #1e293b;">
                    #${item.id}
                    ${
                      item.client_name && item.client_name !== "-"
                        ? `<div style="font-size: 11px; font-weight: 400; color: #64748b; margin-top: 2px;">${item.client_name}</div>`
                        : ""
                    }
                  </td>
                  <td style="padding: 10px 12px; font-weight: 600; color: #1e293b;">
                    ${item.invoice_number}
                  </td>
                  <td style="padding: 10px 12px; text-align: center;">
                    ${renderChecklistBadge(item.isInvoicePresent)}
                  </td>
                  <td style="padding: 10px 12px; text-align: center;">
                    ${renderChecklistBadge(item.isKantaParchiPresent)}
                  </td>
                  <td style="padding: 10px 12px; text-align: center;">
                    ${renderChecklistBadge(item.isBiltyPresent)}
                  </td>
                </tr>
              `
              )
              .join("");

      // 12. Generate CRM Executive HTML rows (Checklist: Order ID, Intimation, Receiving Proof, Delivery & Weight)
      const crmRowsHtml =
        crmItems.length === 0
          ? `
          <tr>
            <td colspan="4" style="
              padding: 16px;
              text-align: center;
              color: #16a34a;
              background-color: #f0fdf4;
              font-weight: 500;
            ">
              ✓ No late tasks for CRM Executive. All Intimation, Receiving, and Delivery details completed or on schedule.
            </td>
          </tr>
        `
          : crmItems
              .map(
                (item) => `
                <tr style="border-bottom: 1px solid #e2e8f0;">
                  <td style="padding: 10px 12px; font-weight: 600; color: #1e293b;">
                    #${item.id}
                    ${
                      item.client_name && item.client_name !== "-"
                        ? `<div style="font-size: 11px; font-weight: 400; color: #64748b; margin-top: 2px;">${item.client_name}</div>`
                        : ""
                    }
                  </td>
                  <td style="padding: 10px 12px; text-align: center;">
                    ${renderChecklistBadge(item.intimation)}
                  </td>
                  <td style="padding: 10px 12px; text-align: center;">
                    ${renderChecklistBadge(item.receiving)}
                  </td>
                  <td style="padding: 10px 12px; text-align: center;">
                    ${renderChecklistBadge(item.delivery)}
                  </td>
                </tr>
              `
              )
              .join("");

      // 13. Prepare email subject and shared replacements
      const appName = config.branding.companyName;
      const formattedDate = dateFormatter.format(now);

      const subject =
        totalPending > 0
          ? `⚠️ Daily Late Work Report: ${totalPending} Overdue Task${
              totalPending > 1 ? "s" : ""
            } - ${formattedDate}`
          : `✅ Daily Work Report: All Clear (No Overdue Tasks) - ${formattedDate}`;

      const replacements = {
        appName,
        report_date: reportDateStr,
        total_pending: String(totalPending),
        total_vikas_pending: String(vikasItems.length),
        total_gagan_pending: String(gaganItems.length),
        total_crm_pending: String(crmItems.length),
        vikas_rows: vikasRowsHtml,
        gagan_rows: gaganRowsHtml,
        crm_rows: crmRowsHtml,
      };

      // 11. Send the report to every eligible recipient
      for (const recipient of recipients) {
        await sendMail({
          to: recipient.email_id,
          subject,
          templateName: "daily-pending-work-report",
          replacements: {
            ...replacements,
            name: recipient.username || recipient.role || "User",
            ea_name: recipient.username || recipient.role || "User",
          },
        });

        console.log(`CRON: Successfully sent daily pending work report to ${recipient.email_id}`);
      }
    } catch (error) {
      console.error("CRON Error during generating pending end of day work report:", error.message);
    }
  }

  // async getCrmPendingDispatchData() {
  //   try {
  //     const query = `
  //     SELECT
  //       *
  //     FROM sales_orders
  //     WHERE dispatch_info->>'dispatch_status' IS DISTINCT FROM 'true'
  //       AND dispatch_info->>'partial_dispatch' IS DISTINCT FROM 'true'
  //       AND vehicle_arrangement IS NULL;
  //   `;
  //     const result = await pool.query(query);
  //     return result.rows.map((row) => {
  //       const dispatchPlannedDate = getPlannedDeliveryTargetDate(row.delivery_date, WORK_CONFIG);

  //       return {
  //         ...row,
  //         dispatch_planned_date: dispatchPlannedDate ? formatToIST(dispatchPlannedDate) : null,
  //       };
  //     });
  //   } catch (error) {
  //     throw error;
  //   }
  // }

  // async getCrmPendingDispatchData() {
  //   try {
  //     const query = `
  //     SELECT
  //       *
  //     FROM sales_orders
  //     WHERE NULLIF(BTRIM(vehicle_arrangement->>'actual_deliver_date'), '') IS NULL
  //       AND delivery_date IS NOT NULL
  //       AND delivery_date::date < (NOW() AT TIME ZONE 'Asia/Kolkata')::date
  //       AND LOWER(BTRIM(COALESCE(rod_size, ''))) <> 'dross'
  //       AND dispatch_info->>'dispatch_type' IS DISTINCT FROM 'Order Cancel'
  //     ORDER BY delivery_date ASC NULLS LAST, id ASC;
  //   `;

  //     const result = await pool.query(query);

  //     return result.rows.map((row) => {
  //       const dispatchPlannedDate = row.delivery_date
  //         ? getPlannedDeliveryTargetDate(row.delivery_date, WORK_CONFIG)
  //         : null;

  //       return {
  //         ...row,
  //         dispatch_planned_date: dispatchPlannedDate ? formatToIST(dispatchPlannedDate) : null,
  //       };
  //     });
  //   } catch (error) {
  //     throw error;
  //   }
  // }

  async getCrmPendingDispatchData(startDate = null, endDate = null) {
    try {
      const normalizedStart = startDate ? String(startDate).trim() : null;
      const normalizedEnd = endDate ? String(endDate).trim() : null;

      const query = `
        SELECT
          *
        FROM sales_orders
        WHERE NULLIF(BTRIM(vehicle_arrangement->>'actual_deliver_date'), '') IS NULL
          AND delivery_date IS NOT NULL
          AND ($1::date IS NULL OR delivery_date::date >= $1::date)
          AND ($2::date IS NULL OR delivery_date::date <= $2::date)
          AND LOWER(BTRIM(COALESCE(rod_size, ''))) <> 'dross'
          AND dispatch_info->>'dispatch_type' IS DISTINCT FROM 'Order Cancel'
        ORDER BY delivery_date ASC NULLS LAST, id ASC;
      `;

      const result = await pool.query(query, [normalizedStart, normalizedEnd]);

      return result.rows.map((row) => {
        const dispatchPlannedDate = row.delivery_date
          ? getPlannedDeliveryTargetDate(row.delivery_date, WORK_CONFIG)
          : null;

        return {
          ...row,
          dispatch_planned_date: dispatchPlannedDate ? formatToIST(dispatchPlannedDate) : null,
        };
      });
    } catch (error) {
      console.error("Error loading CRM pending dispatch data:", error);
      throw error;
    }
  }

  // async getCrmDelayDispatchDataThisWeek(startDate = null, endDate = null) {
  //   const addDays = (dateString, days) => {
  //     const date = new Date(`${dateString}T00:00:00Z`);
  //     date.setUTCDate(date.getUTCDate() + days);
  //     return date.toISOString().slice(0, 10);
  //   };

  //   try {
  //     const { weekStart: defaultWeekStart } = getCurrentKpiWeekDates();
  //     const weekStart = startDate || defaultWeekStart;
  //     const weekEnd = endDate || addDays(weekStart, 6);

  //     const query = `
  //       WITH normalized_orders AS (
  //         SELECT
  //           so.*,
  //           so.delivery_date::date AS planned_delivery_date,
  //           ((NULLIF(BTRIM(so.vehicle_arrangement->>'actual_deliver_date'), ''))::timestamptz
  //             AT TIME ZONE 'Asia/Kolkata') AS actual_delivery_date,
  //           NULLIF(BTRIM(so.invoice_and_dispatch->>'actual_dispatch_date'), '')
  //             AS invoice_completed_date
  //         FROM public.sales_orders so
  //         WHERE so.delivery_date IS NOT NULL
  //           AND so.order_status = 'Order Completed'
  //           AND NULLIF(BTRIM(so.vehicle_arrangement->>'actual_deliver_date'), '') IS NOT NULL
  //           AND LOWER(BTRIM(COALESCE(so.rod_size, ''))) <> 'dross'
  //           AND COALESCE(BTRIM(so.dispatch_info->>'dispatch_type'), '') <> 'Order Cancel'
  //       )
  //       SELECT *
  //       FROM normalized_orders
  //       WHERE planned_delivery_date BETWEEN $1::date AND $2::date
  //         AND actual_delivery_date::date BETWEEN $1::date AND $2::date
  //         AND planned_delivery_date < actual_delivery_date::date
  //       ORDER BY planned_delivery_date ASC, id ASC;
  //     `;

  //     const result = await pool.query(query, [weekStart, weekEnd]);

  //     return result.rows;
  //   } catch (error) {
  //     console.error("Error loading delayed dispatch data for this week:", error);
  //     throw error;
  //   }
  // }

  // async getCrmDelayDispatchDataThisWeek(startDate = null, endDate = null) {
  //   const addDays = (dateString, days) => {
  //     const date = new Date(`${dateString}T00:00:00Z`);
  //     date.setUTCDate(date.getUTCDate() + days);
  //     return date.toISOString().slice(0, 10);
  //   };

  //   try {
  //     const { weekStart: defaultWeekStart } = getCurrentKpiWeekDates();
  //     const weekStart = startDate || defaultWeekStart;
  //     const weekEnd = endDate || addDays(weekStart, 6);

  //     const query = `
  //       WITH normalized_orders AS (
  //         SELECT
  //           so.*,
  //           so.delivery_date::date AS planned_delivery_date,
  //           CASE
  //             WHEN NULLIF(BTRIM(so.invoice_and_dispatch->>'actual_dispatch_date'), '') IS NULL THEN NULL
  //             WHEN LENGTH(BTRIM(so.invoice_and_dispatch->>'actual_dispatch_date')) <= 10
  //               THEN ((so.invoice_and_dispatch->>'actual_dispatch_date')::date::timestamp AT TIME ZONE 'Asia/Kolkata')
  //             ELSE ((so.invoice_and_dispatch->>'actual_dispatch_date')::timestamp AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')
  //           END AS actual_delivery_date,
  //           NULLIF(BTRIM(so.invoice_and_dispatch->>'actual_dispatch_date'), '')
  //             AS invoice_completed_date
  //         FROM public.sales_orders so
  //         WHERE so.delivery_date IS NOT NULL
  //           AND so.order_status = 'Order Completed'
  //           AND NULLIF(BTRIM(so.invoice_and_dispatch->>'actual_dispatch_date'), '') IS NOT NULL
  //           AND LOWER(BTRIM(COALESCE(so.rod_size, ''))) <> 'dross'
  //           AND COALESCE(BTRIM(so.dispatch_info->>'dispatch_type'), '') <> 'Order Cancel'
  //       )
  //       SELECT *
  //       FROM normalized_orders
  //       WHERE planned_delivery_date BETWEEN $1::date AND $2::date
  //         AND actual_delivery_date::date BETWEEN $1::date AND $2::date
  //         AND planned_delivery_date < actual_delivery_date::date
  //       ORDER BY planned_delivery_date ASC, id ASC;
  //     `;

  //     const result = await pool.query(query, [weekStart, weekEnd]);

  //     return result.rows;
  //   } catch (error) {
  //     console.error("Error loading delayed dispatch data for this week:", error);
  //     throw error;
  //   }
  // }

  async getCrmDelayDispatchDataThisWeek(startDate = null, endDate = null) {
    const addDays = (dateString, days) => {
      const date = new Date(`${dateString}T00:00:00Z`);
      date.setUTCDate(date.getUTCDate() + days);
      return date.toISOString().slice(0, 10);
    };

    try {
      const { weekStart: defaultWeekStart } = getCurrentKpiWeekDates();
      const weekStart = startDate || defaultWeekStart;
      const weekEnd = endDate || addDays(weekStart, 6);

      const query = `
        WITH normalized_orders AS (
          SELECT
            so.*,
            so.delivery_date::date AS planned_delivery_date,
            (
              CASE
                WHEN NULLIF(BTRIM(so.invoice_and_dispatch->>'actual_dispatch_date'), '') IS NULL THEN NULL
                WHEN LENGTH(BTRIM(so.invoice_and_dispatch->>'actual_dispatch_date')) <= 10
                  THEN (so.invoice_and_dispatch->>'actual_dispatch_date')::date
                ELSE ((so.invoice_and_dispatch->>'actual_dispatch_date')::timestamp AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date
              END
            ) AS actual_delivery_date,
            (
              CASE
                WHEN NULLIF(BTRIM(so.invoice_and_dispatch->>'actual_dispatch_date'), '') IS NULL THEN NULL
                WHEN LENGTH(BTRIM(so.invoice_and_dispatch->>'actual_dispatch_date')) <= 10
                  THEN (so.invoice_and_dispatch->>'actual_dispatch_date')::date::text
                ELSE (((so.invoice_and_dispatch->>'actual_dispatch_date')::timestamp AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date)::text
              END
            ) AS invoice_completed_date
          FROM public.sales_orders so
          WHERE so.delivery_date IS NOT NULL
            AND so.order_status = 'Order Completed'
            AND NULLIF(BTRIM(so.invoice_and_dispatch->>'actual_dispatch_date'), '') IS NOT NULL
            AND LOWER(BTRIM(COALESCE(so.rod_size, ''))) <> 'dross'
            AND COALESCE(BTRIM(so.dispatch_info->>'dispatch_type'), '') <> 'Order Cancel'
        )
        SELECT *
        FROM normalized_orders
        WHERE planned_delivery_date BETWEEN $1::date AND $2::date
          AND actual_delivery_date BETWEEN $1::date AND $2::date
          AND planned_delivery_date < actual_delivery_date
        ORDER BY planned_delivery_date ASC, id ASC;
      `;

      const result = await pool.query(query, [weekStart, weekEnd]);

      return result.rows;
    } catch (error) {
      console.error("Error loading delayed dispatch data for this week:", error);
      throw error;
    }
  }

  // async getCrmDelayDispatchBacklogDataThisWeek(startDate = null, endDate = null) {
  //   const addDays = (dateString, days) => {
  //     const date = new Date(`${dateString}T00:00:00Z`);
  //     date.setUTCDate(date.getUTCDate() + days);
  //     return date.toISOString().slice(0, 10);
  //   };

  //   try {
  //     const { weekStart: defaultWeekStart } = getCurrentKpiWeekDates();
  //     const weekStart = startDate || defaultWeekStart;
  //     const weekEnd = endDate || addDays(weekStart, 6);

  //     const query = `
  //       WITH normalized_orders AS (
  //         SELECT
  //           so.*,
  //           ((so.delivery_date::timestamp + INTERVAL '18 hours')
  //             AT TIME ZONE 'Asia/Kolkata') AS planned_date,
  //           ((NULLIF(BTRIM(so.vehicle_arrangement->>'actual_deliver_date'), ''))::timestamptz
  //             AT TIME ZONE 'Asia/Kolkata') AS actual_delivery_date,
  //           CASE
  //             WHEN NULLIF(BTRIM(so.invoice_and_dispatch->>'actual_dispatch_date'), '') IS NULL THEN NULL
  //             WHEN LENGTH(BTRIM(so.invoice_and_dispatch->>'actual_dispatch_date')) <= 10
  //               THEN ((so.invoice_and_dispatch->>'actual_dispatch_date')::date::timestamp AT TIME ZONE 'Asia/Kolkata')
  //             ELSE ((so.invoice_and_dispatch->>'actual_dispatch_date')::timestamp AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')
  //           END AS invoice_completed_date
  //         FROM public.sales_orders so
  //         WHERE so.delivery_date IS NOT NULL
  //           AND so.order_status = 'Order Completed'
  //           AND NULLIF(BTRIM(so.vehicle_arrangement->>'actual_deliver_date'), '') IS NOT NULL
  //           AND LOWER(BTRIM(COALESCE(so.rod_size, ''))) <> 'dross'
  //           AND COALESCE(BTRIM(so.dispatch_info->>'dispatch_type'), '') <> 'Order Cancel'
  //       )
  //       SELECT *
  //       FROM normalized_orders
  //       WHERE planned_date::date < $1::date
  //         AND actual_delivery_date::date BETWEEN $1::date AND $2::date
  //         AND planned_date::date <= (NOW() AT TIME ZONE 'Asia/Kolkata')::date
  //         AND actual_delivery_date::date <= (NOW() AT TIME ZONE 'Asia/Kolkata')::date
  //       ORDER BY actual_delivery_date ASC, id ASC;
  //     `;

  //     const result = await pool.query(query, [weekStart, weekEnd]);

  //     return result.rows.map((row) => ({
  //       ...row,
  //       planned_date: row.planned_date ? formatToIST(row.planned_date) : null,
  //       actual_delivery_date: row.actual_delivery_date
  //         ? formatToIST(row.actual_delivery_date)
  //         : null,
  //       invoice_completed_date: row.invoice_completed_date
  //         ? formatToIST(row.invoice_completed_date)
  //         : null,
  //     }));
  //   } catch (error) {
  //     console.error("Error loading delayed dispatch backlog data for this week:", error);
  //     throw error;
  //   }
  // }

  // async getCrmPendingPaymentsData() {
  //   try {
  //     const query = `
  //       SELECT
  //         *,
  //         (vehicle_arrangement->>'actual_deliver_date')::timestamptz
  //           + INTERVAL '10 days' AS planned_payment_date
  //       FROM sales_orders
  //       WHERE vehicle_arrangement->>'actual_deliver_date' IS NOT NULL
  //         AND payment_status->>'payment_done_at' IS NULL
  //         AND (
  //           payment_status IS NULL
  //           OR payment_status->>'payment_status' IS DISTINCT FROM 'true'
  //         );
  //     `;
  //     const result = await pool.query(query);
  //     return result.rows.map((row) => ({
  //       ...row,
  //       planned_payment_date: row.planned_payment_date
  //         ? formatToIST(row.planned_payment_date)
  //         : null,
  //     }));
  //   } catch (error) {
  //     throw error;
  //   }
  // }

  async getCrmDelayDispatchBacklogDataThisWeek(startDate = null, endDate = null) {
    const addDays = (dateString, days) => {
      const date = new Date(`${dateString}T00:00:00Z`);
      date.setUTCDate(date.getUTCDate() + days);
      return date.toISOString().slice(0, 10);
    };

    try {
      const { weekStart: defaultWeekStart } = getCurrentKpiWeekDates();
      const weekStart = startDate || defaultWeekStart;
      const weekEnd = endDate || addDays(weekStart, 6);

      const query = `
        WITH normalized_orders AS (
          SELECT
            so.*,
            so.delivery_date::date AS planned_delivery_date,
            (
              CASE
                WHEN NULLIF(BTRIM(so.invoice_and_dispatch->>'actual_dispatch_date'), '') IS NULL THEN NULL
                WHEN LENGTH(BTRIM(so.invoice_and_dispatch->>'actual_dispatch_date')) <= 10
                  THEN (so.invoice_and_dispatch->>'actual_dispatch_date')::date
                ELSE ((so.invoice_and_dispatch->>'actual_dispatch_date')::timestamp AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date
              END
            ) AS actual_delivery_date,
            (
              CASE
                WHEN NULLIF(BTRIM(so.invoice_and_dispatch->>'actual_dispatch_date'), '') IS NULL THEN NULL
                WHEN LENGTH(BTRIM(so.invoice_and_dispatch->>'actual_dispatch_date')) <= 10
                  THEN (so.invoice_and_dispatch->>'actual_dispatch_date')::date::text
                ELSE (((so.invoice_and_dispatch->>'actual_dispatch_date')::timestamp AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date)::text
              END
            ) AS invoice_completed_date
          FROM public.sales_orders so
          WHERE so.delivery_date IS NOT NULL
            AND so.order_status = 'Order Completed'
            AND NULLIF(BTRIM(so.invoice_and_dispatch->>'actual_dispatch_date'), '') IS NOT NULL
            AND LOWER(BTRIM(COALESCE(so.rod_size, ''))) <> 'dross'
            AND COALESCE(BTRIM(so.dispatch_info->>'dispatch_type'), '') <> 'Order Cancel'
        )
        SELECT *
        FROM normalized_orders
        WHERE planned_delivery_date < $1::date
          AND actual_delivery_date BETWEEN $1::date AND $2::date
          AND planned_delivery_date < actual_delivery_date
        ORDER BY actual_delivery_date ASC, id ASC;
      `;

      const result = await pool.query(query, [weekStart, weekEnd]);

      return result.rows;
    } catch (error) {
      console.error("Error loading delayed dispatch backlog data for this week:", error);
      throw error;
    }
  }

  // async getCrmPendingPaymentsData() {
  //   try {
  //     //   const query = `
  //     //   SELECT
  //     //     *,
  //     //     (vehicle_arrangement->>'actual_deliver_date')::timestamptz
  //     //       + INTERVAL '10 days' AS planned_payment_date
  //     //   FROM sales_orders
  //     //   WHERE vehicle_arrangement->>'actual_deliver_date' IS NOT NULL
  //     //     AND payment_status->>'payment_done_at' IS NULL
  //     //     AND (
  //     //       payment_status IS NULL
  //     //       OR payment_status->>'payment_status' IS DISTINCT FROM 'true'
  //     //     )
  //     //     AND LOWER(BTRIM(COALESCE(rod_size, ''))) <> 'dross'
  //     //     AND dispatch_info->>'dispatch_type' IS DISTINCT FROM 'Order Cancel';
  //     // `;

  //     const query = `
  //     SELECT
  //       *,
  //       NULLIF(BTRIM(vehicle_arrangement->>'actual_deliver_date'), '')::timestamptz
  //         + INTERVAL '10 days' AS planned_payment_date
  //     FROM sales_orders
  //     WHERE NULLIF(BTRIM(vehicle_arrangement->>'actual_deliver_date'), '') IS NOT NULL
  //       AND NULLIF(BTRIM(payment_status->>'payment_done_at'), '') IS NULL
  //       AND payment_status->>'payment_status' IS DISTINCT FROM 'true'
  //       AND (
  //         (NULLIF(BTRIM(vehicle_arrangement->>'actual_deliver_date'), '')::timestamptz
  //           + INTERVAL '10 days') AT TIME ZONE 'Asia/Kolkata'
  //       )::date <= (NOW() AT TIME ZONE 'Asia/Kolkata')::date
  //       AND LOWER(BTRIM(COALESCE(rod_size, ''))) <> 'dross'
  //       AND dispatch_info->>'dispatch_type' IS DISTINCT FROM 'Order Cancel'
  //     ORDER BY planned_payment_date, id;
  //   `;

  //     const result = await pool.query(query);

  //     return result.rows.map((row) => ({
  //       ...row,
  //       planned_payment_date: row.planned_payment_date
  //         ? formatToIST(row.planned_payment_date)
  //         : null,
  //     }));
  //   } catch (error) {
  //     throw error;
  //   }
  // }

  // async getCrmPendingPaymentsData() {
  //   try {
  //     const query = `
  //       SELECT
  //         so.*,
  //         osr.invoice_date::date AS invoice_date,
  //         (osr.invoice_date::date + 10)::text AS planned_payment_date,
  //         osr.balance AS pending_balance,
  //         osr.is_collected
  //       FROM public.overdue_summary_report osr
  //       INNER JOIN public.sales_orders so
  //         ON so.invoice_and_dispatch->'invoices' @> jsonb_build_array(
  //           jsonb_build_object('invoice', osr.invoice_no)
  //         )
  //       WHERE osr.is_collected = false
  //         AND osr.is_deleted = false
  //         AND osr.invoice_date IS NOT NULL
  //         AND (osr.invoice_date::date + 10) <= (NOW() AT TIME ZONE 'Asia/Kolkata')::date
  //         AND LOWER(BTRIM(COALESCE(so.rod_size, ''))) <> 'dross'
  //         AND COALESCE(BTRIM(so.dispatch_info->>'dispatch_type'), '') <> 'Order Cancel'
  //       ORDER BY planned_payment_date, so.id;
  //     `;

  //     const result = await pool.query(query);

  //     return result.rows;
  //   } catch (error) {
  //     console.error("Error loading pending payments data:", error);
  //     throw error;
  //   }
  // }

  async getCrmPendingPaymentsData() {
    try {
      const query = `
        SELECT DISTINCT ON (osr.invoice_no)
          so.*,
          osr.invoice_no,
          osr.invoice_date::date AS invoice_date,
          (osr.invoice_date::date + 11)::text AS planned_payment_date,
          osr.balance AS pending_balance,
          osr.is_collected
        FROM public.overdue_summary_report osr
        INNER JOIN public.sales_orders so
          ON osr.sale_order_id = so.id
        WHERE osr.is_collected = false
          AND osr.is_deleted = false
          AND osr.invoice_no IS NOT NULL
          AND BTRIM(osr.invoice_no::text) <> ''
          AND osr.invoice_date IS NOT NULL
          AND (osr.invoice_date::date + 11) <= (NOW() AT TIME ZONE 'Asia/Kolkata')::date
          AND LOWER(BTRIM(COALESCE(so.dispatch_type, ''))) <> 'advance'
          AND LOWER(BTRIM(COALESCE(so.rod_size, ''))) <> 'dross'
          AND COALESCE(BTRIM(so.dispatch_info->>'dispatch_type'), '') <> 'Order Cancel'
        ORDER BY osr.invoice_no, planned_payment_date, so.id;
      `;

      const result = await pool.query(query);

      return result.rows;
    } catch (error) {
      console.error("Error loading pending payments data:", error);
      throw error;
    }
  }

  //   async getCrmPaymentsDelayDataThisWeek(startDate, endDate) {
  //     try {
  //       // const query = `
  //       //   SELECT
  //       //     *,
  //       //     (vehicle_arrangement->>'actual_deliver_date')::timestamptz
  //       //       + INTERVAL '10 days' AS planned_payment_date,

  //       //     (payment_status->>'payment_done_at')::timestamptz
  //       //       AS actual_payment_date

  //       //   FROM sales_orders
  //       //   WHERE vehicle_arrangement->>'actual_deliver_date' IS NOT NULL
  //       //     AND payment_status->>'payment_status' = 'true'

  //       //     AND (
  //       //       (vehicle_arrangement->>'actual_deliver_date')::timestamptz
  //       //         + INTERVAL '10 days'
  //       //     ) >= COALESCE(
  //       //       $1::date::timestamp AT TIME ZONE 'Asia/Kolkata',
  //       //       '-infinity'::timestamptz
  //       //     )

  //       //     AND (
  //       //       (vehicle_arrangement->>'actual_deliver_date')::timestamptz
  //       //         + INTERVAL '10 days'
  //       //     ) < COALESCE(
  //       //       ($2::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata',
  //       //       'infinity'::timestamptz
  //       //     )

  //       //     AND (payment_status->>'payment_done_at')::timestamptz
  //       //       >= COALESCE(
  //       //         $1::date::timestamp AT TIME ZONE 'Asia/Kolkata',
  //       //         '-infinity'::timestamptz
  //       //       )

  //       //     AND (payment_status->>'payment_done_at')::timestamptz
  //       //       < COALESCE(
  //       //         ($2::date + 1)::timestamp AT TIME ZONE 'Asia/Kolkata',
  //       //         'infinity'::timestamptz
  //       //       );
  //       // `;

  //       const query = `
  //   SELECT
  //     *,
  //     (vehicle_arrangement->>'actual_deliver_date')::timestamptz
  //       AS actual_deliver_date,

  //     (vehicle_arrangement->>'actual_deliver_date')::timestamptz
  //       + INTERVAL '10 days' AS planned_payment_date,

  //     (payment_status->>'payment_done_at')::timestamptz
  //       AS actual_payment_date

  //   FROM sales_orders
  //   WHERE vehicle_arrangement->>'actual_deliver_date' IS NOT NULL
  //     AND payment_status->>'payment_status' = 'true'

  //     -- Actual delivery date range
  //     AND (vehicle_arrangement->>'actual_deliver_date')::timestamptz
  //       >= COALESCE($1::date, '-infinity'::date)

  //     AND (vehicle_arrangement->>'actual_deliver_date')::timestamptz
  //       < COALESCE($2::date + 1, 'infinity'::date)

  //     -- Planned payment date range (delivery date + 10 days)
  //     AND (
  //       (vehicle_arrangement->>'actual_deliver_date')::timestamptz
  //         + INTERVAL '10 days'
  //     ) >= COALESCE($1::date, '-infinity'::date)

  //     AND (
  //       (vehicle_arrangement->>'actual_deliver_date')::timestamptz
  //         + INTERVAL '10 days'
  //     ) < COALESCE($2::date + 1, 'infinity'::date)

  //     -- Actual payment date range
  //     AND (payment_status->>'payment_done_at')::timestamptz
  //       >= COALESCE($1::date, '-infinity'::date)

  //       AND LOWER(BTRIM(COALESCE(rod_size, ''))) <> 'dross'
  // AND dispatch_info->>'dispatch_type' IS DISTINCT FROM 'Order Cancel'

  //     AND (payment_status->>'payment_done_at')::timestamptz
  //       < COALESCE($2::date + 1, 'infinity'::date)
  //       AND (created_at AT TIME ZONE 'Asia/Kolkata')::date
  //   <= (NOW() AT TIME ZONE 'Asia/Kolkata')::date;
  // `;
  //       const result = await pool.query(query, [startDate || null, endDate || null]);
  //       return result.rows;
  //     } catch (error) {
  //       throw error;
  //     }
  //   }

  // async getCrmComplaintsDataThisWeek(startDate, endDate) {
  //   try {
  //     const query = `
  // SELECT
  //   ci.sale_order_id::int AS order_id,
  //   so.client_name AS vendor_name,
  //   so.quantity_mt AS quantity,
  //   so.invoice_and_dispatch->'invoices'->0->>'invoice' AS invoice,

  //   ci.created_at AS received_date,
  //   ci.description AS issue_details,
  //   ci.complaint_status AS status,
  //   ci.documents AS docs,
  // ci.is_within_tat AS tat_status,
  // ci.replacement_info AS replacement_info

  // FROM complaint_info ci
  // LEFT JOIN sales_orders so
  //   ON so.id = ci.sale_order_id

  //     WHERE ci.created_at >= COALESCE($1::date, '-infinity'::date)
  //       AND ci.created_at < COALESCE($2::date + 1, 'infinity'::date)
  //       AND ci.replacement_info IS NULL
  //        AND LOWER(BTRIM(COALESCE(so.rod_size, ''))) <> 'dross'
  // AND so.dispatch_info->>'dispatch_type' IS DISTINCT FROM 'Order Cancel';
  //   `;
  //     const result = await pool.query(query, [startDate || null, endDate || null]);
  //     return result.rows;
  //   } catch (error) {
  //     throw error;
  //   }
  // }

  async getCrmPaymentsDelayDataThisWeek(startDate = null, endDate = null) {
    const addDays = (dateString, days) => {
      const date = new Date(`${dateString}T00:00:00Z`);
      date.setUTCDate(date.getUTCDate() + days);
      return date.toISOString().slice(0, 10);
    };

    try {
      const { weekStart: defaultWeekStart } = getCurrentKpiWeekDates();
      const weekStart = startDate || defaultWeekStart;
      const weekEnd = endDate || addDays(weekStart, 6);

      const query = `
        WITH normalized_payments AS (
          SELECT
            so.*,
            COALESCE(balance_summary.pending_balance, 0) AS pending_balance,
            
            (NULLIF(BTRIM(so.vehicle_arrangement->>'actual_deliver_date'), '')::timestamptz
              AT TIME ZONE 'Asia/Kolkata') AS actual_deliver_date,
            ((NULLIF(BTRIM(so.vehicle_arrangement->>'actual_deliver_date'), '')::timestamptz
              + INTERVAL '10 days') AT TIME ZONE 'Asia/Kolkata') AS planned_payment_date,
            (NULLIF(BTRIM(so.payment_status->>'payment_done_at'), '')::timestamptz
              AT TIME ZONE 'Asia/Kolkata') AS actual_payment_date
          FROM public.sales_orders so

          LEFT JOIN LATERAL (
              SELECT SUM(osr.balance) AS pending_balance
              FROM public.overdue_summary_report osr
              WHERE osr.sale_order_id = so.id
                AND osr.is_deleted = false
                AND osr.is_collected = false
            ) balance_summary ON TRUE

          WHERE NULLIF(BTRIM(so.vehicle_arrangement->>'actual_deliver_date'), '') IS NOT NULL
            AND NULLIF(BTRIM(so.payment_status->>'payment_done_at'), '') IS NOT NULL
            AND so.payment_status->>'payment_status' = 'true'
            AND LOWER(BTRIM(COALESCE(so.rod_size, ''))) <> 'dross'
            AND COALESCE(BTRIM(so.dispatch_info->>'dispatch_type'), '') <> 'Order Cancel'
            AND (so.created_at AT TIME ZONE 'Asia/Kolkata')::date
                <= (NOW() AT TIME ZONE 'Asia/Kolkata')::date
        )
        SELECT *
        FROM normalized_payments
        WHERE planned_payment_date::date BETWEEN $1::date AND $2::date
          AND actual_payment_date::date BETWEEN $1::date AND $2::date
          AND planned_payment_date < actual_payment_date
        ORDER BY planned_payment_date ASC, id ASC;
      `;

      const result = await pool.query(query, [weekStart, weekEnd]);

      return result.rows;
    } catch (error) {
      console.error("Error loading delayed payments data for this week:", error);
      throw error;
    }
  }

  // jhjk

  async getCrmComplaintsDataThisWeek(startDate, endDate) {
    try {
      const query = `
      SELECT
        ci.complaint_id,
        ci.sale_order_id::int AS order_id,
        so.client_name AS vendor_name,
        so.quantity_mt AS quantity,
        so.invoice_and_dispatch->'invoices'->0->>'invoice' AS invoice,

        ci.created_at AS received_date,
        ci.updated_at AS closed_date,
        ci.description AS issue_details,
        ci.complaint_status AS status,
        ci.documents AS docs,
        ci.is_within_tat AS tat_status,
        ci.replacement_info AS replacement_info

      FROM public.complaint_info ci
      LEFT JOIN public.sales_orders so
        ON so.id = ci.sale_order_id
      WHERE (
        (
          LOWER(BTRIM(COALESCE(ci.complaint_status, ''))) = 'closed'
          AND ci.updated_at::date >= COALESCE($1::date, '-infinity'::date)
          AND ci.updated_at::date < COALESCE($2::date + 1, 'infinity'::date)
        )
        OR (
          LOWER(BTRIM(COALESCE(ci.complaint_status, ''))) IN ('open', 'call action done')
          AND ci.created_at::date >= COALESCE($1::date, '-infinity'::date)
          AND ci.created_at::date < COALESCE($2::date + 1, 'infinity'::date)
        )
      )
        AND LOWER(BTRIM(COALESCE(so.rod_size, ''))) <> 'dross'
        AND so.dispatch_info->>'dispatch_type' IS DISTINCT FROM 'Order Cancel'
      ORDER BY ci.complaint_id;
    `;

      const result = await pool.query(query, [startDate || null, endDate || null]);
      return result.rows;
    } catch (error) {
      throw error;
    }
  }

  async getCrmReplacementsDataThisWeek(startDate, endDate) {
    try {
      const query = `
        SELECT
          ci.sale_order_id::int AS order_id,
          so.client_name AS vendor_name,
          so.quantity_mt AS quantity,
          ci.visit_action_related->>'quantity_replaced' AS replaced_quantity,
          so.invoice_and_dispatch->'invoices'->>'invoice' AS invoice,

          ci.created_at AS received_date,
          ci.description AS issue_details,
          ci.complaint_status AS status,
          ci.documents AS docs,
          ci.is_within_tat AS tat_status,
          ci.replacement_info AS replacement_info

        FROM complaint_info ci
        LEFT JOIN sales_orders so
          ON so.id = ci.sale_order_id

        WHERE ci.created_at >= COALESCE($1::date, '-infinity'::date)
          AND ci.created_at < COALESCE($2::date + 1, 'infinity'::date)
          AND ci.visit_action_related ? 'quantity_replaced'
          AND ci.replacement_info IS NOT NULL
          AND LOWER(BTRIM(COALESCE(so.rod_size, ''))) <> 'dross'
        AND so.dispatch_info->>'dispatch_type' IS DISTINCT FROM 'Order Cancel'
        AND (
        ((vehicle_arrangement->>'actual_deliver_date')::timestamptz
          + INTERVAL '10 days') AT TIME ZONE 'Asia/Kolkata'
      )::date <= (NOW() AT TIME ZONE 'Asia/Kolkata')::date;
      `;
      const result = await pool.query(query, [startDate || null, endDate || null]);
      return result.rows;
    } catch (error) {
      throw error;
    }
  }

  // CRM Work Report Services

  // async getCrmKpiTotalDispatchPlanByDate() {
  //   const addDays = (dateString, days) => {
  //     const date = new Date(`${dateString}T00:00:00Z`);
  //     date.setUTCDate(date.getUTCDate() + days);
  //     return date.toISOString().slice(0, 10);
  //   };

  //   const getWeekStart = (dateString) => {
  //     const parts = getISTComponents(dateString);
  //     if (!parts) return null;

  //     const date = new Date(Date.UTC(parts.year, parts.month, parts.day));
  //     date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  //     return date.toISOString().slice(0, 10);
  //   };

  //   try {
  //     const { weekStart: currentWeekStart } = getCurrentKpiWeekDates();
  //     const currentWeekEnd = addDays(currentWeekStart, 6);
  //     const todayIst = getISTComponents(new Date().toISOString())?.dateString;

  //     const query = `
  //     SELECT
  //       id AS order_id,
  //       sale_order_generation->'sale_order_details'->>'orderno' AS order_no,
  //       client_name,
  //       created_at,
  //       delivery_date::date::text AS planned_delivery_date,
  //       NULLIF(BTRIM(invoice_and_dispatch->>'actual_dispatch_date'), '') AS actual_delivery_date,
  //       NULLIF(BTRIM(vehicle_arrangement->>'actual_deliver_date'), '') IS NULL AS is_pending
  //     FROM public.sales_orders
  //     WHERE delivery_date IS NOT NULL
  //       AND delivery_date::date <> $3::date
  //       AND LOWER(BTRIM(COALESCE(rod_size, ''))) <> 'dross'
  //       AND COALESCE(BTRIM(dispatch_info->>'dispatch_type'), '') <> 'Order Cancel'
  //       AND (
  //         (delivery_date::date BETWEEN $1::date AND $2::date)
  //         OR
  //         (
  //           delivery_date::date < $1::date
  //           AND (
  //             NULLIF(BTRIM(invoice_and_dispatch->>'actual_dispatch_date'), '') IS NULL
  //             OR (
  //               NULLIF(BTRIM(invoice_and_dispatch->>'actual_dispatch_date'), '') IS NOT NULL
  //               AND (
  //                 CASE
  //                   WHEN LENGTH(BTRIM(invoice_and_dispatch->>'actual_dispatch_date')) <= 10
  //                     THEN (invoice_and_dispatch->>'actual_dispatch_date')::date
  //                   ELSE ((invoice_and_dispatch->>'actual_dispatch_date')::timestamp AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date
  //                 END
  //               ) BETWEEN $1::date AND $2::date
  //             )
  //           )
  //         )
  //       )
  //     ORDER BY delivery_date::date, id;
  //   `;

  //     const { rows } = await pool.query(query, [currentWeekStart, currentWeekEnd, todayIst]);

  //     const orderDetails = [];

  //     const pushOrderDetail = (row, originalPlanDate = null) => {
  //       orderDetails.push({
  //         order_id: row.order_id,
  //         order_no: row.order_no,
  //         client_name: row.client_name,
  //         created_at: row.created_at,
  //         planned_delivery_date: row.planned_delivery_date,
  //         actual_delivery_date: row.actual_delivery_date || null,
  //         ...(originalPlanDate && {
  //           is_carry_forward: true,
  //           original_plan_date: originalPlanDate,
  //         }),
  //       });
  //     };

  //     for (const row of rows) {
  //       const targetDate = getPlannedDeliveryTargetDate(row.planned_delivery_date, WORK_CONFIG);
  //       const plannedDate = targetDate ? getISTComponents(targetDate)?.dateString : null;

  //       if (!plannedDate || plannedDate === todayIst) continue;

  //       pushOrderDetail(row);

  //       if (!row.is_pending) continue;

  //       const originalWeekStart = getWeekStart(plannedDate);
  //       if (!originalWeekStart || originalWeekStart >= currentWeekStart) continue;

  //       for (
  //         let week = addDays(originalWeekStart, 7);
  //         week <= currentWeekStart;
  //         week = addDays(week, 7)
  //       ) {
  //         const carryDate = addDays(week, 3);
  //         if (carryDate !== todayIst) {
  //           pushOrderDetail(row, plannedDate);
  //         }
  //       }
  //     }

  //     return orderDetails;
  //   } catch (error) {
  //     console.error("Error loading Total Dispatch plan by date:", error);
  //     throw error;
  //   }
  // }

  // async getCrmKpiTotalDispatchPlanByDate(startDate = null, endDate = null) {
  //   const addDays = (dateString, days) => {
  //     const date = new Date(`${dateString}T00:00:00Z`);
  //     date.setUTCDate(date.getUTCDate() + days);
  //     return date.toISOString().slice(0, 10);
  //   };

  //   const getWeekStart = (dateString) => {
  //     const parts = getISTComponents(dateString);
  //     if (!parts) return null;

  //     const date = new Date(Date.UTC(parts.year, parts.month, parts.day));
  //     date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  //     return date.toISOString().slice(0, 10);
  //   };

  //   const normalizeDateOnly = (value) => {
  //     if (!value) return null;
  //     const str = String(value).trim();
  //     if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;
  //     return getISTComponents(str)?.dateString || null;
  //   };

  //   try {
  //     const { weekStart: currentWeekStart } = getCurrentKpiWeekDates();
  //     const todayIst = getISTComponents(new Date().toISOString())?.dateString;

  //     const parsedStart = normalizeDateOnly(startDate);
  //     const parsedEnd = normalizeDateOnly(endDate);

  //     // Anchor on startDate (or endDate if only endDate is passed), defaulting to current KPI week
  //     const anchorDate = parsedStart || parsedEnd || currentWeekStart;
  //     const targetWeekStart = getWeekStart(anchorDate) || currentWeekStart;
  //     const targetWeekEnd =
  //       parsedEnd && getWeekStart(parsedEnd) === targetWeekStart
  //         ? parsedEnd
  //         : addDays(targetWeekStart, 6);

  //     const query = `
  //       SELECT
  //         id AS order_id,
  //         sale_order_generation->'sale_order_details'->>'orderno' AS order_no,
  //         client_name,
  //         created_at,
  //         delivery_date::date::text AS planned_delivery_date,
  //         NULLIF(BTRIM(invoice_and_dispatch->>'actual_dispatch_date'), '') AS actual_delivery_date,
  //         NULLIF(BTRIM(vehicle_arrangement->>'actual_deliver_date'), '') IS NULL AS is_pending
  //       FROM public.sales_orders
  //       WHERE delivery_date IS NOT NULL
  //         AND delivery_date::date <> $3::date
  //         AND LOWER(BTRIM(COALESCE(rod_size, ''))) <> 'dross'
  //         AND COALESCE(BTRIM(dispatch_info->>'dispatch_type'), '') <> 'Order Cancel'
  //         AND (
  //           (delivery_date::date BETWEEN $1::date AND $2::date)
  //           OR
  //           (
  //             delivery_date::date < $1::date
  //             AND (
  //               NULLIF(BTRIM(invoice_and_dispatch->>'actual_dispatch_date'), '') IS NULL
  //               OR (
  //                 NULLIF(BTRIM(invoice_and_dispatch->>'actual_dispatch_date'), '') IS NOT NULL
  //                 AND (
  //                   CASE
  //                     WHEN LENGTH(BTRIM(invoice_and_dispatch->>'actual_dispatch_date')) <= 10
  //                       THEN (invoice_and_dispatch->>'actual_dispatch_date')::date
  //                     ELSE ((invoice_and_dispatch->>'actual_dispatch_date')::timestamp AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date
  //                   END
  //                 ) BETWEEN $1::date AND $2::date
  //               )
  //             )
  //           )
  //         )
  //       ORDER BY delivery_date::date, id;
  //     `;

  //     const { rows } = await pool.query(query, [targetWeekStart, targetWeekEnd, todayIst]);

  //     const orderDetails = [];

  //     const pushOrderDetail = (row, originalPlanDate = null) => {
  //       orderDetails.push({
  //         order_id: row.order_id,
  //         order_no: row.order_no,
  //         client_name: row.client_name,
  //         created_at: row.created_at,
  //         planned_delivery_date: row.planned_delivery_date,
  //         actual_delivery_date: row.actual_delivery_date || null,
  //         ...(originalPlanDate && {
  //           is_carry_forward: true,
  //           original_plan_date: originalPlanDate,
  //         }),
  //       });
  //     };

  //     for (const row of rows) {
  //       const targetDate = getPlannedDeliveryTargetDate(row.planned_delivery_date, WORK_CONFIG);
  //       const plannedDate = targetDate ? getISTComponents(targetDate)?.dateString : null;

  //       if (!plannedDate || plannedDate === todayIst) continue;

  //       pushOrderDetail(row);

  //       if (!row.is_pending) continue;

  //       const originalWeekStart = getWeekStart(plannedDate);
  //       if (!originalWeekStart || originalWeekStart >= targetWeekStart) continue;

  //       for (
  //         let week = addDays(originalWeekStart, 7);
  //         week <= targetWeekStart;
  //         week = addDays(week, 7)
  //       ) {
  //         const carryDate = addDays(week, 3);
  //         if (carryDate !== todayIst) {
  //           pushOrderDetail(row, plannedDate);
  //         }
  //       }
  //     }

  //     return orderDetails;
  //   } catch (error) {
  //     console.error("Error loading Total Dispatch plan by date:", error);
  //     throw error;
  //   }
  // }

  async getCrmKpiTotalDispatchPlanByDate(startDate = null, endDate = null) {
    const addDays = (dateString, days) => {
      const date = new Date(`${dateString}T00:00:00Z`);
      date.setUTCDate(date.getUTCDate() + days);
      return date.toISOString().slice(0, 10);
    };

    const getWeekStart = (dateString) => {
      const parts = getISTComponents(dateString);
      if (!parts) return null;

      const date = new Date(Date.UTC(parts.year, parts.month, parts.day));
      date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
      return date.toISOString().slice(0, 10);
    };

    const normalizeDateOnly = (value) => {
      if (!value) return null;
      const str = String(value).trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;
      return getISTComponents(str)?.dateString || null;
    };

    try {
      const { weekStart: currentWeekStart } = getCurrentKpiWeekDates();

      const parsedStart = normalizeDateOnly(startDate);
      const parsedEnd = normalizeDateOnly(endDate);

      const anchorDate = parsedStart || parsedEnd || currentWeekStart;
      const targetWeekStart = getWeekStart(anchorDate) || currentWeekStart;
      const targetWeekEnd =
        parsedEnd && getWeekStart(parsedEnd) === targetWeekStart
          ? parsedEnd
          : addDays(targetWeekStart, 6);

      const isViewingCurrentWeek = targetWeekStart === currentWeekStart;

      const query = `
        SELECT
          id AS order_id,
          sale_order_generation->'sale_order_details'->>'orderno' AS order_no,
          client_name,
          created_at,
          delivery_date::date::text AS planned_delivery_date,
          NULLIF(BTRIM(invoice_and_dispatch->>'actual_dispatch_date'), '') AS actual_delivery_date,
          NULLIF(BTRIM(vehicle_arrangement->>'actual_deliver_date'), '') IS NULL AS is_pending,
          COALESCE((dispatch_info->>'partial_dispatch')::boolean, false) AS is_partial_dispatch
        FROM public.sales_orders
        WHERE delivery_date IS NOT NULL
          AND LOWER(BTRIM(COALESCE(rod_size, ''))) <> 'dross'
          AND COALESCE(BTRIM(dispatch_info->>'dispatch_type'), '') <> 'Order Cancel'
          AND (
            (delivery_date::date BETWEEN $1::date AND $2::date)
            OR
            (
              delivery_date::date < $1::date
              AND (
                NULLIF(BTRIM(invoice_and_dispatch->>'actual_dispatch_date'), '') IS NULL
                OR (
                  NULLIF(BTRIM(invoice_and_dispatch->>'actual_dispatch_date'), '') IS NOT NULL
                  AND (
                    CASE
                      WHEN LENGTH(BTRIM(invoice_and_dispatch->>'actual_dispatch_date')) <= 10
                        THEN (invoice_and_dispatch->>'actual_dispatch_date')::date
                      ELSE ((invoice_and_dispatch->>'actual_dispatch_date')::timestamp AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date
                    END
                  ) BETWEEN $1::date AND $2::date
                )
              )
            )
          )
        ORDER BY delivery_date::date, id;
      `;

      const { rows } = await pool.query(query, [targetWeekStart, targetWeekEnd]);

      const orderDetails = [];
      const seenOrderIds = new Set();

      const pushOrderDetail = (row, originalPlanDate = null) => {
        const key = String(row.order_id);
        if (seenOrderIds.has(key)) return;
        seenOrderIds.add(key);

        orderDetails.push({
          order_id: row.order_id,
          order_no: row.order_no,
          client_name: row.client_name,
          created_at: row.created_at,
          planned_delivery_date: row.planned_delivery_date,
          actual_delivery_date: row.actual_delivery_date || null,
          ...(row.is_partial_dispatch && { is_partial_dispatch: true }),
          ...(originalPlanDate && {
            is_carry_forward: true,
            original_plan_date: originalPlanDate,
          }),
        });
      };

      for (const row of rows) {
        const targetDate = getPlannedDeliveryTargetDate(row.planned_delivery_date, WORK_CONFIG);
        const plannedDate = targetDate ? getISTComponents(targetDate)?.dateString : null;

        if (!plannedDate) continue;

        const originalWeekStart = getWeekStart(plannedDate);
        const isInCurrentWeek =
          Boolean(originalWeekStart) && originalWeekStart === currentWeekStart;

        // Include partial dispatch child orders when in the current week
        if (row.is_partial_dispatch && !isInCurrentWeek) {
          continue;
        }

        const shouldCarryForward =
          isViewingCurrentWeek &&
          Boolean(row.is_pending) &&
          Boolean(originalWeekStart) &&
          originalWeekStart < currentWeekStart;

        pushOrderDetail(row, shouldCarryForward ? plannedDate : null);
      }

      return orderDetails;
    } catch (error) {
      console.error("Error loading Total Dispatch plan by date:", error);
      throw error;
    }
  }

  // Getting Total Dispatch plan by date with carry forward logic but excluding current date orders
  // async getCrmKpiTotalDispatchPlanByDate(startDate = null, endDate = null) {
  //   const addDays = (dateString, days) => {
  //     const date = new Date(`${dateString}T00:00:00Z`);
  //     date.setUTCDate(date.getUTCDate() + days);
  //     return date.toISOString().slice(0, 10);
  //   };

  //   const getWeekStart = (dateString) => {
  //     const parts = getISTComponents(dateString);
  //     if (!parts) return null;

  //     const date = new Date(Date.UTC(parts.year, parts.month, parts.day));
  //     date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  //     return date.toISOString().slice(0, 10);
  //   };

  //   const normalizeDateOnly = (value) => {
  //     if (!value) return null;
  //     const str = String(value).trim();
  //     if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;
  //     return getISTComponents(str)?.dateString || null;
  //   };

  //   try {
  //     const { weekStart: currentWeekStart } = getCurrentKpiWeekDates();
  //     const todayIst = getISTComponents(new Date().toISOString())?.dateString;

  //     const parsedStart = normalizeDateOnly(startDate);
  //     const parsedEnd = normalizeDateOnly(endDate);

  //     const anchorDate = parsedStart || parsedEnd || currentWeekStart;
  //     const targetWeekStart = getWeekStart(anchorDate) || currentWeekStart;
  //     const targetWeekEnd =
  //       parsedEnd && getWeekStart(parsedEnd) === targetWeekStart
  //         ? parsedEnd
  //         : addDays(targetWeekStart, 6);

  //     const isViewingCurrentWeek = targetWeekStart === currentWeekStart;

  //     const query = `
  //       SELECT
  //         id AS order_id,
  //         sale_order_generation->'sale_order_details'->>'orderno' AS order_no,
  //         client_name,
  //         created_at,
  //         delivery_date::date::text AS planned_delivery_date,
  //         NULLIF(BTRIM(invoice_and_dispatch->>'actual_dispatch_date'), '') AS actual_delivery_date,
  //         NULLIF(BTRIM(vehicle_arrangement->>'actual_deliver_date'), '') IS NULL AS is_pending,
  //         COALESCE((dispatch_info->>'partial_dispatch')::boolean, false) AS is_partial_dispatch
  //       FROM public.sales_orders
  //       WHERE delivery_date IS NOT NULL
  //         AND (
  //           delivery_date::date <> $3::date
  //           OR NULLIF(BTRIM(invoice_and_dispatch->>'actual_dispatch_date'), '') IS NOT NULL
  //         )
  //         AND LOWER(BTRIM(COALESCE(rod_size, ''))) <> 'dross'
  //         AND COALESCE(BTRIM(dispatch_info->>'dispatch_type'), '') <> 'Order Cancel'
  //         AND (
  //           (delivery_date::date BETWEEN $1::date AND $2::date)
  //           OR
  //           (
  //             delivery_date::date < $1::date
  //             AND (
  //               NULLIF(BTRIM(invoice_and_dispatch->>'actual_dispatch_date'), '') IS NULL
  //               OR (
  //                 NULLIF(BTRIM(invoice_and_dispatch->>'actual_dispatch_date'), '') IS NOT NULL
  //                 AND (
  //                   CASE
  //                     WHEN LENGTH(BTRIM(invoice_and_dispatch->>'actual_dispatch_date')) <= 10
  //                       THEN (invoice_and_dispatch->>'actual_dispatch_date')::date
  //                     ELSE ((invoice_and_dispatch->>'actual_dispatch_date')::timestamp AT TIME ZONE 'UTC' AT TIME ZONE 'Asia/Kolkata')::date
  //                   END
  //                 ) BETWEEN $1::date AND $2::date
  //               )
  //             )
  //           )
  //         )
  //       ORDER BY delivery_date::date, id;
  //     `;

  //     const { rows } = await pool.query(query, [targetWeekStart, targetWeekEnd, todayIst]);

  //     const orderDetails = [];
  //     const seenOrderIds = new Set();

  //     const pushOrderDetail = (row, originalPlanDate = null) => {
  //       const key = String(row.order_id);
  //       if (seenOrderIds.has(key)) return;
  //       seenOrderIds.add(key);

  //       orderDetails.push({
  //         order_id: row.order_id,
  //         order_no: row.order_no,
  //         client_name: row.client_name,
  //         created_at: row.created_at,
  //         planned_delivery_date: row.planned_delivery_date,
  //         actual_delivery_date: row.actual_delivery_date || null,
  //         ...(row.is_partial_dispatch && { is_partial_dispatch: true }),
  //         ...(originalPlanDate && {
  //           is_carry_forward: true,
  //           original_plan_date: originalPlanDate,
  //         }),
  //       });
  //     };

  //     for (const row of rows) {
  //       const targetDate = getPlannedDeliveryTargetDate(row.planned_delivery_date, WORK_CONFIG);
  //       const plannedDate = targetDate ? getISTComponents(targetDate)?.dateString : null;

  //       if (!plannedDate) continue;
  //       if (plannedDate === todayIst && !row.actual_delivery_date) continue;

  //       const originalWeekStart = getWeekStart(plannedDate);
  //       const isInCurrentWeek =
  //         Boolean(originalWeekStart) && originalWeekStart === currentWeekStart;

  //       // Include partial dispatch child orders when in the current week
  //       if (row.is_partial_dispatch && !isInCurrentWeek) {
  //         continue;
  //       }

  //       const shouldCarryForward =
  //         isViewingCurrentWeek &&
  //         Boolean(row.is_pending) &&
  //         Boolean(originalWeekStart) &&
  //         originalWeekStart < currentWeekStart;

  //       pushOrderDetail(row, shouldCarryForward ? plannedDate : null);
  //     }

  //     return orderDetails;
  //   } catch (error) {
  //     console.error("Error loading Total Dispatch plan by date:", error);
  //     throw error;
  //   }
  // }

  async getClientWeeklyDashboard({ weekStart, category }) {
    try {
      const metaQuery = pool.query(
        `WITH week_range AS (
           SELECT
             d - (EXTRACT(ISODOW FROM d)::int - 1) - 14 AS w1_start,
             d - (EXTRACT(ISODOW FROM d)::int - 1) - 8  AS w1_end,
             d - (EXTRACT(ISODOW FROM d)::int - 1) - 7  AS w2_start,
             d - (EXTRACT(ISODOW FROM d)::int - 1) - 1  AS w2_end,
             d - (EXTRACT(ISODOW FROM d)::int - 1)      AS curr_start,
             d - (EXTRACT(ISODOW FROM d)::int - 1) + 6  AS curr_end
           FROM (
             SELECT COALESCE($1::date, (NOW() AT TIME ZONE 'Asia/Kolkata')::date) AS d
           ) x
         )
         SELECT
           TO_CHAR(w1_start,   'YYYY-MM-DD') AS "w1Start",
           TO_CHAR(w1_end,     'YYYY-MM-DD') AS "w1End",
           TO_CHAR(w2_start,   'YYYY-MM-DD') AS "w2Start",
           TO_CHAR(w2_end,     'YYYY-MM-DD') AS "w2End",
           TO_CHAR(curr_start, 'YYYY-MM-DD') AS "currStart",
           TO_CHAR(curr_end,   'YYYY-MM-DD') AS "currEnd"
         FROM week_range;`,
        [weekStart]
      );

      const columnsQuery = pool.query(
        `WITH week_range AS (
           SELECT (
             d - (EXTRACT(ISODOW FROM d)::int - 1)
           )::date AS curr_start
           FROM (
             SELECT COALESCE($1::date, (NOW() AT TIME ZONE 'Asia/Kolkata')::date) AS d
           ) x
         )
         SELECT
           entry.key,
           MAX(COALESCE(entry.value->>'period_start', split_part(entry.key, '..', 1))) AS period_start,
           MAX(COALESCE(entry.value->>'period_end',   split_part(entry.key, '..', 2))) AS period_end,
           BOOL_AND(COALESCE((entry.value->>'is_visible')::boolean, true)) AS is_visible
         FROM public.client_weekly_plans cwp
         CROSS JOIN week_range wr
         CROSS JOIN LATERAL jsonb_each(cwp.followup_notes) AS entry
         WHERE cwp.week_start = wr.curr_start
         GROUP BY entry.key
         ORDER BY period_start ASC, period_end ASC;`,
        [weekStart]
      );

      const clientsQuery = pool.query(
        `WITH week_range AS (
           SELECT
             d - (EXTRACT(ISODOW FROM d)::int - 1) - 14 AS w1_start,
             d - (EXTRACT(ISODOW FROM d)::int - 1) - 8  AS w1_end,
             d - (EXTRACT(ISODOW FROM d)::int - 1) - 7  AS w2_start,
             d - (EXTRACT(ISODOW FROM d)::int - 1) - 1  AS w2_end,
             d - (EXTRACT(ISODOW FROM d)::int - 1)      AS curr_start,
             d - (EXTRACT(ISODOW FROM d)::int - 1) + 6  AS curr_end
           FROM (
             SELECT COALESCE($1::date, (NOW() AT TIME ZONE 'Asia/Kolkata')::date) AS d
           ) x
         ),
         child_totals AS (
           SELECT
             NULLIF(dispatch_info->>'partial_dispatch_from', '')::int AS parent_id,
             SUM(quantity_mt) AS child_qty
           FROM sales_orders
           WHERE dispatch_info->>'partial_dispatch' = 'true'
           GROUP BY 1
         ),
         parent_orders AS (
           SELECT
             so.client_name,
             (so.created_at AT TIME ZONE 'Asia/Kolkata')::date AS order_date,
             so.quantity_mt + COALESCE(ct.child_qty, 0)        AS total_qty
           FROM sales_orders so
           LEFT JOIN child_totals ct ON ct.parent_id = so.id
           WHERE COALESCE(so.dispatch_info->>'partial_dispatch', 'false') <> 'true'
         ),
         customer_aliases AS (
           SELECT DISTINCT ON (alias_name)
             customer_id,
             alias_name
           FROM (
             SELECT id AS customer_id, LOWER(TRIM(company_name)) AS alias_name, 1 AS priority
             FROM customers
             WHERE COALESCE(is_deleted, false) = false
               AND company_name IS NOT NULL
             UNION ALL
             SELECT id AS customer_id, LOWER(TRIM(child_name)) AS alias_name, 2 AS priority
             FROM customers, LATERAL unnest(COALESCE(child_companies, ARRAY[]::text[])) AS child_name
             WHERE COALESCE(is_deleted, false) = false
               AND TRIM(child_name) <> ''
           ) raw_aliases
           ORDER BY alias_name, priority, customer_id
         ),
         sales_by_customer AS (
           SELECT
             ca.customer_id,
             TO_CHAR(MAX(po.order_date), 'YYYY-MM-DD') AS last_order_date,
             COALESCE(
               SUM(po.total_qty) FILTER (
                 WHERE po.order_date BETWEEN wr.w1_start AND wr.w1_end
               ), 0
             ) AS w1_actual_mt,
             COALESCE(
               SUM(po.total_qty) FILTER (
                 WHERE po.order_date BETWEEN wr.w2_start AND wr.w2_end
               ), 0
             ) AS w2_actual_mt,
             COALESCE(
               SUM(po.total_qty) FILTER (
                 WHERE po.order_date BETWEEN wr.curr_start AND wr.curr_end
               ), 0
             ) AS curr_actual_mt
           FROM parent_orders po
           CROSS JOIN week_range wr
           INNER JOIN customer_aliases ca
             ON ca.alias_name = LOWER(TRIM(po.client_name))
           GROUP BY ca.customer_id
         )
         SELECT
           c.id AS customer_id,
           UPPER(TRIM(c.category)) AS category,
           c.company_name AS client_name,
           c.crm,
           c.sales_person,
           sbc.last_order_date,
           jsonb_build_object(
             TO_CHAR(wr.w1_start, 'YYYY-MM-DD'), jsonb_build_object(
               'plan_mt',   COALESCE(p_w1.planned_qty_mt, 0),
               'actual_mt', COALESCE(sbc.w1_actual_mt, 0),
               'has_plan',  (p_w1.id IS NOT NULL)
             ),
             TO_CHAR(wr.w2_start, 'YYYY-MM-DD'), jsonb_build_object(
               'plan_mt',   COALESCE(p_w2.planned_qty_mt, 0),
               'actual_mt', COALESCE(sbc.w2_actual_mt, 0),
               'has_plan',  (p_w2.id IS NOT NULL)
             ),
             TO_CHAR(wr.curr_start, 'YYYY-MM-DD'), jsonb_build_object(
               'plan_mt',   COALESCE(p_curr.planned_qty_mt, 0),
               'actual_mt', COALESCE(sbc.curr_actual_mt, 0),
               'has_plan',  (p_curr.id IS NOT NULL)
             )
           ) AS weekly_data,
           COALESCE(p_curr.followup_notes, '{}'::jsonb) AS followup_notes,
           p_curr.updated_at
         FROM customers c
         CROSS JOIN week_range wr
         LEFT JOIN sales_by_customer sbc
           ON sbc.customer_id = c.id
         LEFT JOIN client_weekly_plans p_w1
           ON p_w1.customer_id = c.id AND p_w1.week_start = wr.w1_start
         LEFT JOIN client_weekly_plans p_w2
           ON p_w2.customer_id = c.id AND p_w2.week_start = wr.w2_start
         LEFT JOIN client_weekly_plans p_curr
           ON p_curr.customer_id = c.id AND p_curr.week_start = wr.curr_start
         WHERE COALESCE(c.is_deleted, false) = false
           AND UPPER(TRIM(COALESCE(c.category, ''))) IN ('A+', 'A', 'B', 'C', 'REVIVAL')
           AND ($2::text IS NULL OR UPPER(TRIM(c.category)) = $2::text)
         ORDER BY
           CASE UPPER(TRIM(c.category))
             WHEN 'A+'      THEN 1
             WHEN 'A'       THEN 2
             WHEN 'B'       THEN 3
             WHEN 'C'       THEN 4
             WHEN 'REVIVAL' THEN 5
             ELSE 6
           END,
           c.id ASC;`,
        [weekStart, category]
      );

      const [metaRes, columnsRes, clientsRes] = await Promise.all([
        metaQuery,
        columnsQuery,
        clientsQuery,
      ]);

      const m = metaRes.rows[0];
      return {
        meta: {
          weeks: [
            { weekStart: m.w1Start, weekEnd: m.w1End, isCurrent: false },
            { weekStart: m.w2Start, weekEnd: m.w2End, isCurrent: false },
            { weekStart: m.currStart, weekEnd: m.currEnd, isCurrent: true },
          ],
          lastWeekStart: m.w2Start,
          lastWeekEnd: m.w2End,
          currentWeekStart: m.currStart,
          currentWeekEnd: m.currEnd,
          followupColumns: columnsRes.rows,
        },
        clients: clientsRes.rows,
      };
    } catch (error) {
      console.error("Error loading client weekly dashboard:", error);
      throw error;
    }
  }

  async upsertClientWeeklyPlan({ customerId, weekStart, plannedQtyMt, note, userId }) {
    try {
      let noteKey = null;
      let notePayload = null;

      if (note) {
        noteKey = `${note.period_start}..${note.period_end}`;

        const visRes = await pool.query(
          `SELECT COALESCE(
             BOOL_AND(COALESCE((cwp.followup_notes -> $2 ->> 'is_visible')::boolean, true)),
             true
           ) AS is_visible
           FROM public.client_weekly_plans cwp
           WHERE cwp.week_start = ($1::date - (EXTRACT(ISODOW FROM $1::date)::int - 1))::date
             AND cwp.followup_notes ? $2;`,
          [weekStart, noteKey]
        );

        const currentVisible = visRes.rows[0]?.is_visible ?? true;

        notePayload = JSON.stringify({
          period_start: note.period_start,
          period_end: note.period_end,
          strategy: note.strategy,
          comments: note.comments,
          is_visible: currentVisible,
          updated_by: userId,
          updated_at: new Date().toISOString(),
        });
      }

      const { rows } = await pool.query(
        `WITH normalized AS (
           SELECT ($2::date - (EXTRACT(ISODOW FROM $2::date)::int - 1))::date AS monday_date
         )
         INSERT INTO public.client_weekly_plans (
           customer_id,
           week_start,
           planned_qty_mt,
           followup_notes,
           created_by,
           updated_by
         )
         SELECT
           $1::int,
           n.monday_date,
           COALESCE($3::numeric, 0),
           CASE
             WHEN $4::text IS NOT NULL AND $5::jsonb IS NOT NULL
               THEN jsonb_build_object($4::text, $5::jsonb)
             ELSE '{}'::jsonb
           END,
           $6::int,
           $6::int
         FROM normalized n
         ON CONFLICT (customer_id, week_start)
         DO UPDATE SET
           planned_qty_mt = COALESCE($3::numeric, public.client_weekly_plans.planned_qty_mt),
           followup_notes = CASE
             WHEN $4::text IS NOT NULL AND $5::jsonb IS NOT NULL
               THEN public.client_weekly_plans.followup_notes || jsonb_build_object($4::text, $5::jsonb)
             ELSE public.client_weekly_plans.followup_notes
           END,
           updated_by = $6::int,
           updated_at = NOW()
         RETURNING *;`,
        [customerId, weekStart, plannedQtyMt, noteKey, notePayload, userId]
      );

      return rows[0];
    } catch (error) {
      console.error("Error upserting client weekly plan:", error);
      throw error;
    }
  }

  async upsertWeeklyFollowupColumn({ weekStart, periodStart, periodEnd, isVisible, userId }) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");

      const mondayRes = await client.query(
        `SELECT TO_CHAR(($1::date - (EXTRACT(ISODOW FROM $1::date)::int - 1))::date, 'YYYY-MM-DD') AS monday_date;`,
        [weekStart]
      );
      const mondayDate = mondayRes.rows[0].monday_date;
      const key = `${periodStart}..${periodEnd}`;

      const updateRes = await client.query(
        `UPDATE public.client_weekly_plans
         SET
           followup_notes = jsonb_set(
             followup_notes,
             ARRAY[$2::text, 'is_visible'],
             to_jsonb($3::boolean),
             true
           ),
           updated_by = $4::int,
           updated_at = NOW()
         WHERE week_start = $1::date
           AND followup_notes ? $2::text
         RETURNING id;`,
        [mondayDate, key, isVisible, userId]
      );

      if (updateRes.rowCount === 0) {
        const firstCustRes = await client.query(
          `SELECT id
           FROM public.customers
           WHERE COALESCE(is_deleted, false) = false
             AND UPPER(TRIM(COALESCE(category, ''))) IN ('A+', 'A', 'B', 'C', 'REVIVAL')
           ORDER BY
             CASE UPPER(TRIM(category))
               WHEN 'A+'      THEN 1
               WHEN 'A'       THEN 2
               WHEN 'B'       THEN 3
               WHEN 'C'       THEN 4
               WHEN 'REVIVAL' THEN 5
               ELSE 6
             END,
             id ASC
           LIMIT 1;`
        );

        if (firstCustRes.rowCount > 0) {
          const anchorCustomerId = firstCustRes.rows[0].id;
          const initialEntry = JSON.stringify({
            period_start: periodStart,
            period_end: periodEnd,
            strategy: "",
            comments: "",
            is_visible: isVisible,
            updated_by: userId,
            updated_at: new Date().toISOString(),
          });

          await client.query(
            `INSERT INTO public.client_weekly_plans (
               customer_id,
               week_start,
               planned_qty_mt,
               followup_notes,
               created_by,
               updated_by
             )
             VALUES ($1::int, $2::date, 0, jsonb_build_object($3::text, $4::jsonb), $5::int, $5::int)
             ON CONFLICT (customer_id, week_start)
             DO UPDATE SET
               followup_notes = public.client_weekly_plans.followup_notes || jsonb_build_object($3::text, $4::jsonb),
               updated_by = $5::int,
               updated_at = NOW();`,
            [anchorCustomerId, mondayDate, key, initialEntry, userId]
          );
        }
      }

      await client.query("COMMIT");

      return {
        week_start: mondayDate,
        period_start: periodStart,
        period_end: periodEnd,
        key,
        is_visible: isVisible,
      };
    } catch (error) {
      await client.query("ROLLBACK");
      console.error("Error updating weekly followup column visibility:", error);
      throw error;
    } finally {
      client.release();
    }
  }

  async bulkUpsertClientWeeklyPlans({ items, userId }) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const savedRows = [];
      const nowIso = new Date().toISOString();

      for (const item of items) {
        const customerId = Number(item.customer_id);
        const plannedQtyMt =
          item.planned_qty_mt !== undefined && item.planned_qty_mt !== null
            ? Number(item.planned_qty_mt)
            : null;

        let mergedNotesJson = null;
        if (Array.isArray(item.notes) && item.notes.length > 0) {
          const notesMap = {};
          for (const n of item.notes) {
            const key = `${n.period_start}..${n.period_end}`;
            notesMap[key] = {
              period_start: n.period_start,
              period_end: n.period_end,
              strategy: String(n.strategy ?? ""),
              comments: String(n.comments ?? ""),
              is_visible: typeof n.is_visible === "boolean" ? n.is_visible : true,
              updated_by: userId,
              updated_at: nowIso,
            };
          }
          mergedNotesJson = JSON.stringify(notesMap);
        }

        const { rows } = await client.query(
          `WITH normalized AS (
             SELECT ($2::date - (EXTRACT(ISODOW FROM $2::date)::int - 1))::date AS monday_date
           )
           INSERT INTO public.client_weekly_plans (
             customer_id,
             week_start,
             planned_qty_mt,
             followup_notes,
             created_by,
             updated_by
           )
           SELECT
             $1::int,
             n.monday_date,
             COALESCE($3::numeric, 0),
             COALESCE($4::jsonb, '{}'::jsonb),
             $5::int,
             $5::int
           FROM normalized n
           ON CONFLICT (customer_id, week_start)
           DO UPDATE SET
             planned_qty_mt = COALESCE($3::numeric, public.client_weekly_plans.planned_qty_mt),
             followup_notes = CASE
               WHEN $4::jsonb IS NOT NULL
                 THEN public.client_weekly_plans.followup_notes || $4::jsonb
               ELSE public.client_weekly_plans.followup_notes
             END,
             updated_by = $5::int,
             updated_at = NOW()
           RETURNING *;`,
          [customerId, item.week_start, plannedQtyMt, mergedNotesJson, userId]
        );

        savedRows.push(rows[0]);
      }

      await client.query("COMMIT");
      return savedRows;
    } catch (error) {
      await client.query("ROLLBACK");
      console.error("Error bulk upserting client weekly plans:", error);
      throw error;
    } finally {
      client.release();
    }
  }

  async getWeeklyFollowupHistory({ weekStart = null }) {
    try {
      const { rows } = await pool.query(
        `SELECT
           TO_CHAR(cwp.week_start, 'YYYY-MM-DD') AS week_start,
           entry.key AS period_key,
           COALESCE(entry.value->>'period_start', split_part(entry.key, '..', 1)) AS period_start,
           COALESCE(entry.value->>'period_end',   split_part(entry.key, '..', 2)) AS period_end,
           BOOL_AND(COALESCE((entry.value->>'is_visible')::boolean, true)) AS is_visible,
           COALESCE(
             jsonb_agg(
               jsonb_build_object(
                 'customer_id', c.id,
                 'client_name', c.company_name,
                 'category',    UPPER(TRIM(c.category)),
                 'strategy',    COALESCE(entry.value->>'strategy', ''),
                 'comments',    COALESCE(entry.value->>'comments', ''),
                 'updated_at',  entry.value->>'updated_at'
               )
               ORDER BY
                 CASE UPPER(TRIM(c.category))
                   WHEN 'A+'      THEN 1
                   WHEN 'A'       THEN 2
                   WHEN 'B'       THEN 3
                   WHEN 'C'       THEN 4
                   WHEN 'REVIVAL' THEN 5
                   ELSE 6
                 END,
                 c.id ASC
             ) FILTER (
               WHERE COALESCE(TRIM(entry.value->>'strategy'), '') <> ''
                  OR COALESCE(TRIM(entry.value->>'comments'), '') <> ''
             ),
             '[]'::jsonb
           ) AS entries
         FROM public.client_weekly_plans cwp
         INNER JOIN public.customers c
           ON c.id = cwp.customer_id
         CROSS JOIN LATERAL jsonb_each(cwp.followup_notes) AS entry
         WHERE COALESCE(c.is_deleted, false) = false
           AND UPPER(TRIM(COALESCE(c.category, ''))) IN ('A+', 'A', 'B', 'C', 'REVIVAL')
           AND (
             $1::date IS NULL
             OR cwp.week_start = ($1::date - (EXTRACT(ISODOW FROM $1::date)::int - 1))::date
           )
         GROUP BY
           cwp.week_start,
           entry.key,
           COALESCE(entry.value->>'period_start', split_part(entry.key, '..', 1)),
           COALESCE(entry.value->>'period_end',   split_part(entry.key, '..', 2))
         ORDER BY
           cwp.week_start DESC,
           period_start DESC,
           period_end DESC;`,
        [weekStart]
      );

      return rows;
    } catch (error) {
      console.error("Error loading weekly followup history:", error);
      throw error;
    }
  }

  async getClientFollowupHistory({ customerId }) {
    try {
      const { rows } = await pool.query(
        `SELECT
           cwp.customer_id,
           TO_CHAR(cwp.week_start, 'YYYY-MM-DD') AS week_start,
           cwp.planned_qty_mt,
           entry.key AS period_key,
           entry.value->>'period_start' AS period_start,
           entry.value->>'period_end'   AS period_end,
           COALESCE(entry.value->>'strategy', '') AS strategy,
           COALESCE(entry.value->>'comments', '') AS comments,
           COALESCE((entry.value->>'is_visible')::boolean, true) AS is_visible,
           entry.value->>'updated_at'   AS updated_at,
           (entry.value->>'updated_by')::int AS updated_by
         FROM public.client_weekly_plans cwp
         CROSS JOIN LATERAL jsonb_each(cwp.followup_notes) AS entry
         WHERE cwp.customer_id = $1
         ORDER BY
           (entry.value->>'period_start')::date DESC,
           (entry.value->>'period_end')::date DESC,
           cwp.week_start DESC;`,
        [customerId]
      );

      return rows;
    } catch (error) {
      console.error("Error loading client followup history:", error);
      throw error;
    }
  }

  async updateCustomerCategory({ customerId, category }) {
    try {
      const { rows } = await pool.query(
        `UPDATE public.customers
         SET category = $2,
             updated_at = NOW()
         WHERE id = $1
           AND COALESCE(is_deleted, false) = false
         RETURNING id, company_name, category;`,
        [customerId, category]
      );

      return rows[0] || null;
    } catch (error) {
      console.error("Error updating customer category:", error);
      throw error;
    }
  }
}

export default new O2dService();
